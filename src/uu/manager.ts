import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isPushConfigured,
  loadPushConfig,
  sendAndRecordPush,
} from "../push-notify.js";
import {
  listUuDevices,
  listUuSessions,
  probeUuStatus,
  resolveUuCliPath,
  validateDeviceId,
  validateSessionName,
  validateShell,
} from "./cli.js";
import {
  buildFinalizeWriteScript,
  buildListScript,
  buildReadChunkScript,
  buildStatScript,
  buildWriteChunkScript,
  DEFAULT_READ_BYTES,
  extractFileJson,
  MAX_READ_BYTES,
  MAX_TRANSFER_BYTES,
  PULL_CHUNK_BYTES,
  PUSH_CHUNK_BYTES,
  type RemoteFinalizeWriteData,
  type RemoteListData,
  type RemoteReadChunkData,
  type RemoteStatData,
  type RemoteWriteChunkData,
} from "./file.js";
import { isTerminalJobStatus, UuJobStore } from "./jobs.js";
import { normalizeShellForDevice, UuPolicyStore } from "./policy.js";
import { UuSessionPool } from "./pool.js";
import { defaultManagedSessionName } from "./shell.js";
import type {
  UuConfirmMode,
  UuDeviceInfo,
  UuExecMode,
  UuFileOp,
  UuFileWriteMode,
  UuJobRecord,
  UuJobStatus,
  UuPendingRequest,
  UuSessionInfo,
  UuShell,
  UuSnapshot,
  UuTermAction,
} from "./types.js";

const SNAPSHOT_CACHE_TTL_MS = 15000;
const DEFAULT_LEGACY_SESSION_NAME = "orch-default";
const DEFAULT_EXEC_WAIT_MS = 15000;
const MAX_EXEC_WAIT_MS = 50000;
const DEFAULT_EXEC_MAX_BYTES = 8192;

export type BuildWatchCmdFn = (watchId: string, timeoutSec: number) => string;

export interface UuPendingView {
  id: string;
  jobId: string;
  deviceId: string;
  deviceName: string;
  session: string;
  shell: UuShell;
  command?: string;
  reason: string;
  dangerous: boolean;
  expiresAt: number;
}

export interface UuExecToolArgs {
  command: string;
  device?: string;
  shell?: UuShell;
  session?: string;
  mode?: UuExecMode;
  cwd?: string;
  env?: Record<string, string>;
  waitMs?: number;
  timeoutSec?: number;
  maxBytes?: number;
}

export interface UuExecToolResult {
  ok: boolean;
  status: UuJobStatus | "denied";
  jobId?: string;
  deviceId?: string;
  deviceName?: string;
  session?: string;
  shell?: UuShell;
  mode?: UuExecMode;
  exitCode?: number | null;
  cwd?: string;
  output?: string;
  truncated?: boolean;
  totalBytes?: number;
  durationMs?: number;
  sessionRecreated?: boolean;
  remoteMayStillBeRunning?: boolean;
  pending?: UuPendingView;
  watchCommand?: string;
  error?: string;
  candidates?: Array<{
    deviceId: string;
    deviceName: string;
    alias?: string;
    platform: string;
    isOnline: boolean;
    allowed: boolean;
  }>;
}

export interface UuJobToolArgs {
  op: "wait" | "read" | "cancel" | "list";
  jobId?: string;
  device?: string;
  waitMs?: number;
  offset?: number;
  maxBytes?: number;
}

export interface UuJobToolResult {
  ok: boolean;
  op: "wait" | "read" | "cancel" | "list";
  jobId?: string;
  status?: UuJobStatus;
  deviceId?: string;
  deviceName?: string;
  session?: string;
  shell?: UuShell;
  exitCode?: number | null;
  cwd?: string;
  output?: string;
  truncated?: boolean;
  offset?: number;
  nextOffset?: number;
  totalBytes?: number;
  eof?: boolean;
  jobs?: UuJobRecord[];
  watchCommand?: string;
  error?: string;
}

export interface UuDevicesOpArgs {
  op?: "list" | "info" | "alias" | "default" | "close_session";
  device?: string;
  alias?: string;
  session?: string;
  refresh?: boolean;
}

export interface UuTermToolArgs {
  deviceId?: string;
  action: UuTermAction;
  session?: string;
  command?: string;
  shell?: UuShell;
  newName?: string;
  timeoutSec?: number;
  maxBytes?: number;
}

export interface UuTermToolResult {
  ok: boolean;
  action: UuTermAction;
  deviceId: string;
  deviceName?: string;
  session: string;
  jobId?: string;
  exitCode?: number | null;
  cwd?: string;
  output?: string;
  truncated?: boolean;
  remoteMayStillBeRunning?: boolean;
  sessions?: UuSessionInfo[];
  pending?: UuPendingView;
  watchCommand?: string;
  error?: string;
}

export interface UuFileToolArgs {
  op: UuFileOp;
  path: string;
  device?: string;
  content?: string;
  encoding?: "utf8" | "base64";
  mode?: UuFileWriteMode;
  offset?: number;
  length?: number;
  localPath?: string;
}

export interface UuFileToolResult {
  ok: boolean;
  op: UuFileOp;
  status: "completed" | "pending_approval" | "denied" | "failed";
  deviceId?: string;
  deviceName?: string;
  path: string;
  localPath?: string;
  jobId?: string;
  exists?: boolean;
  isDirectory?: boolean;
  size?: number;
  mtimeMs?: number;
  sha256?: string;
  entries?: Array<{
    name: string;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
  }>;
  truncated?: boolean;
  content?: string;
  encoding?: "utf8" | "base64";
  offset?: number;
  nextOffset?: number;
  totalBytes?: number;
  eof?: boolean;
  pending?: UuPendingView;
  watchCommand?: string;
  error?: string;
}

export interface UuApprovalCardResult {
  ok: boolean;
  viewType: "uu_approval";
  pendingId: string;
  found: boolean;
  deviceId?: string;
  deviceName?: string;
  session?: string;
  shell?: UuShell;
  action?: UuTermAction;
  jobId?: string;
  pending?: UuPendingView;
  error?: string;
}

export class UuRemoteManager {
  private readonly dataDir: string;
  private policy: UuPolicyStore;
  private pool = new UuSessionPool();
  private jobs: UuJobStore;
  private buildWatchCmd?: BuildWatchCmdFn;
  private cachedCliPath: string | null = null;
  private cachedAvailable = false;
  private cachedLoggedIn = false;
  private cachedVersion: string | null = null;
  private cachedReason: string | undefined = "尚未探测 UU远程状态";
  private cachedDevices: UuDeviceInfo[] = [];
  private cachedSessionsByDevice: Record<string, UuSessionInfo[]> = {};
  private lastRefreshedAt = 0;
  private refreshPromise: Promise<void> | null = null;

  constructor(dataDir: string, buildWatchCmd?: BuildWatchCmdFn) {
    this.dataDir = dataDir;
    this.policy = new UuPolicyStore(dataDir);
    this.jobs = new UuJobStore(dataDir);
    this.buildWatchCmd = buildWatchCmd;
  }

  private notifyHighRiskPending(pending: UuPendingRequest): void {
    if (!pending.dangerous) return;
    try {
      const cfg = loadPushConfig(this.dataDir);
      if (!cfg.enabled || !isPushConfigured(cfg)) return;
      const preview = (pending.command || pending.filePath || "").slice(0, 160);
      void sendAndRecordPush(this.dataDir, cfg, {
        event: "ask_question",
        title: "🔒 UU 远程高危操作待审批",
        subtitle: `${pending.deviceName} · ${pending.session}`,
        body: `${pending.reason}${preview ? `\n${preview}` : ""}`,
        project: "UU Remote",
        timestamp: Date.now(),
      });
    } catch {
      // Best-effort push notification
    }
  }

  private onPendingExpired = (expired: UuPendingRequest): void => {
    if (expired.jobId) {
      const existing = this.jobs.getJob(expired.jobId);
      if (existing && !isTerminalJobStatus(existing.status)) {
        this.jobs.markTerminal(expired.jobId, {
          status: "expired",
          error: "待审批请求已过期（超过 15 分钟）",
        });
      }
    }
    this.policy.recordAudit({
      source: "app",
      deviceId: expired.deviceId,
      deviceName: expired.deviceName,
      action: expired.action,
      session: expired.session,
      jobId: expired.jobId,
      command: expired.command,
      decision: "expired",
      reason: "待审批请求超时过期",
    });
  };

  private mapDevicesWithMeta(
    rawDevices: Omit<UuDeviceInfo, "allowed" | "alias" | "isDefault" | "trustedUntil">[],
  ): UuDeviceInfo[] {
    const settings = this.policy.getSettings();
    return rawDevices.map((d) => ({
      ...d,
      allowed: this.policy.isAllowedDevice(d.deviceId),
      alias: settings.aliases?.[d.deviceId],
      isDefault: settings.defaultDevice === d.deviceId,
      trustedUntil: this.policy.getActiveTrustUntil(d.deviceId),
    }));
  }

  private getDeviceMeta(deviceId: string): UuDeviceInfo | undefined {
    const raw = this.cachedDevices.find((d) => d.deviceId === deviceId);
    if (!raw) return undefined;
    const settings = this.policy.getSettings();
    return {
      ...raw,
      allowed: this.policy.isAllowedDevice(raw.deviceId),
      alias: settings.aliases?.[raw.deviceId],
      isDefault: settings.defaultDevice === raw.deviceId,
      trustedUntil: this.policy.getActiveTrustUntil(raw.deviceId),
    };
  }

  private toPendingView(item: UuPendingRequest): UuPendingView {
    return {
      id: item.id,
      jobId: item.jobId,
      deviceId: item.deviceId,
      deviceName: item.deviceName,
      session: item.session,
      shell: item.shell,
      command: item.command,
      reason: item.reason,
      dangerous: item.dangerous,
      expiresAt: item.expiresAt,
    };
  }

  private makeWatchCommand(watchId: string, timeoutSec = 900): string | undefined {
    if (!this.buildWatchCmd) return undefined;
    return this.buildWatchCmd(watchId, Math.max(30, Math.min(7200, timeoutSec)));
  }

  async refreshEnvironment(force = false): Promise<UuSnapshot> {
    const now = Date.now();
    if (!force && now - this.lastRefreshedAt < SNAPSHOT_CACHE_TTL_MS) {
      return this.getCachedSnapshot();
    }
    if (this.refreshPromise) {
      await this.refreshPromise;
      return this.getCachedSnapshot();
    }

    this.refreshPromise = (async () => {
      try {
        const cliPath = await resolveUuCliPath();
        this.cachedCliPath = cliPath;
        if (!cliPath) {
          this.cachedAvailable = false;
          this.cachedLoggedIn = false;
          this.cachedVersion = null;
          this.cachedReason =
            "未检测到 uuyc-cli（请确认已安装网易UU远程，或设置环境变量 UU_CLI_PATH）";
          this.cachedDevices = [];
          this.lastRefreshedAt = Date.now();
          return;
        }

        const status = await probeUuStatus(cliPath);
        this.cachedAvailable = status.available;
        this.cachedLoggedIn = status.loggedIn;
        this.cachedVersion = status.version;
        this.cachedReason = status.reason;

        if (status.available) {
          const raw = await listUuDevices(
            cliPath,
            this.policy.getSettings().allowlist,
          );
          this.cachedDevices = this.mapDevicesWithMeta(raw);
        } else {
          this.cachedDevices = [];
        }
        this.lastRefreshedAt = Date.now();
      } catch (err) {
        this.cachedAvailable = false;
        this.cachedReason = err instanceof Error ? err.message : String(err);
        this.lastRefreshedAt = Date.now();
      } finally {
        this.refreshPromise = null;
      }
    })();

    await this.refreshPromise;
    return this.getCachedSnapshot();
  }

  /**
   * Synchronous non-blocking snapshot getter for Dashboard `app_state` polling.
   * Triggers a background refresh if cache is stale.
   */
  getCachedSnapshot(): UuSnapshot {
    if (
      Date.now() - this.lastRefreshedAt >= SNAPSHOT_CACHE_TTL_MS &&
      !this.refreshPromise
    ) {
      void this.refreshEnvironment(false);
    }

    const settings = this.policy.getSettings();
    const devices = this.cachedDevices.map((d) => ({
      ...d,
      allowed: this.policy.isAllowedDevice(d.deviceId),
      alias: settings.aliases?.[d.deviceId],
      isDefault: settings.defaultDevice === d.deviceId,
      trustedUntil: this.policy.getActiveTrustUntil(d.deviceId),
    }));

    return {
      available: this.cachedAvailable,
      loggedIn: this.cachedLoggedIn,
      cliPath: this.cachedCliPath,
      version: this.cachedVersion,
      reason: this.cachedReason,
      lastRefreshedAt: this.lastRefreshedAt,
      settings,
      devices,
      sessionsByDevice: { ...this.cachedSessionsByDevice },
      pending: this.policy.getPending(this.onPendingExpired),
      jobs: this.jobs.getRecentJobs(undefined, 40),
      audit: this.policy.getRecentAudit(),
    };
  }

  private async ensureCliReady(): Promise<
    { ok: true; cliPath: string } | { ok: false; error: string }
  > {
    if (
      !this.cachedCliPath ||
      !this.cachedAvailable ||
      Date.now() - this.lastRefreshedAt > SNAPSHOT_CACHE_TTL_MS
    ) {
      await this.refreshEnvironment(false);
    }
    if (!this.cachedCliPath || !this.cachedAvailable) {
      return {
        ok: false,
        error:
          this.cachedReason || "UU远程不可用，请确认客户端已启动并登录。",
      };
    }
    return { ok: true, cliPath: this.cachedCliPath };
  }

  private updateLocalSessionCache(
    deviceId: string,
    sessionName: string,
    shell: UuShell,
    present: boolean,
  ): void {
    const cur = this.cachedSessionsByDevice[deviceId] ?? [];
    if (present) {
      const idx = cur.findIndex((s) => s.name === sessionName);
      if (idx === -1) {
        this.cachedSessionsByDevice[deviceId] = [
          ...cur,
          { name: sessionName, shell, active: true, managed: true },
        ];
      } else {
        const next = [...cur];
        next[idx] = { ...next[idx], shell, active: true, managed: true };
        this.cachedSessionsByDevice[deviceId] = next;
      }
    } else {
      this.cachedSessionsByDevice[deviceId] = cur.filter(
        (s) => s.name !== sessionName,
      );
    }
  }

  private async refreshDeviceSessions(
    cliPath: string,
    deviceId: string,
  ): Promise<UuSessionInfo[]> {
    const res = await listUuSessions(cliPath, deviceId);
    if (res.ok) {
      const localActive = new Set(this.pool.getActiveSessionNames(deviceId));
      const merged = res.sessions.map((s) => ({
        ...s,
        managed: localActive.has(s.name),
      }));
      this.cachedSessionsByDevice[deviceId] = merged;
      return merged;
    }
    return this.cachedSessionsByDevice[deviceId] ?? [];
  }

  /**
   * Resolve target device from deviceId / alias / fuzzy deviceName / defaultDevice /
   * single online allowlisted device / single online device.
   */
  private async resolveTargetDevice(
    deviceQuery?: string,
  ): Promise<
    | { ok: true; device: UuDeviceInfo }
    | {
        ok: false;
        error: string;
        candidates: Array<{
          deviceId: string;
          deviceName: string;
          alias?: string;
          platform: string;
          isOnline: boolean;
          allowed: boolean;
        }>;
      }
  > {
    if (this.lastRefreshedAt === 0 || this.cachedDevices.length === 0) {
      await this.refreshEnvironment(false);
    }
    const settings = this.policy.getSettings();
    const devices = this.cachedDevices.map((d) => ({
      ...d,
      allowed: this.policy.isAllowedDevice(d.deviceId),
      alias: settings.aliases?.[d.deviceId],
      isDefault: settings.defaultDevice === d.deviceId,
      trustedUntil: this.policy.getActiveTrustUntil(d.deviceId),
    }));
    const candidates = devices.map((d) => ({
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      alias: d.alias,
      platform: d.platform,
      isOnline: d.isOnline,
      allowed: d.allowed,
    }));

    const q = (deviceQuery || "").trim();
    if (q) {
      // 1. Exact deviceId
      const exactId = devices.find((d) => d.deviceId === q);
      if (exactId) return { ok: true, device: exactId };

      // 2. Exact alias (case-insensitive)
      const qLower = q.toLowerCase();
      const exactAlias = devices.find(
        (d) => d.alias && d.alias.toLowerCase() === qLower,
      );
      if (exactAlias) return { ok: true, device: exactAlias };

      // 3. Exact deviceName (case-insensitive)
      const exactName = devices.find(
        (d) => d.deviceName.toLowerCase() === qLower,
      );
      if (exactName) return { ok: true, device: exactName };

      // 4. Unique substring match on deviceName or alias
      const partial = devices.filter(
        (d) =>
          d.deviceName.toLowerCase().includes(qLower) ||
          (d.alias && d.alias.toLowerCase().includes(qLower)),
      );
      if (partial.length === 1) {
        return { ok: true, device: partial[0] };
      }
      if (partial.length > 1) {
        return {
          ok: false,
          error: `设备名 "${q}" 匹配到多个候选设备：${partial.map((d) => `${d.deviceName}(${d.deviceId})`).join(", ")}。请指定更精确的名称或 deviceId。`,
          candidates,
        };
      }
      return {
        ok: false,
        error: `未找到设备 "${q}"。当前可用设备：${devices.length === 0 ? "无" : devices.map((d) => `${d.deviceName}${d.alias ? `[${d.alias}]` : ""}(${d.deviceId}, ${d.isOnline ? "在线" : "离线"})`).join("；")}`,
        candidates,
      };
    }

    // No query -> try defaultDevice -> unique online allowlisted -> unique online
    if (settings.defaultDevice) {
      const def = devices.find((d) => d.deviceId === settings.defaultDevice);
      if (def) return { ok: true, device: def };
    }
    const onlineAllow = devices.filter((d) => d.isOnline && d.allowed);
    if (onlineAllow.length === 1) {
      return { ok: true, device: onlineAllow[0] };
    }
    const onlineAll = devices.filter((d) => d.isOnline);
    if (onlineAll.length === 1) {
      return { ok: true, device: onlineAll[0] };
    }

    return {
      ok: false,
      error:
        devices.length === 0
          ? this.cachedReason || "当前没有可用的 UU 远程设备。"
          : `存在多台设备且未设定默认设备，请通过 device 参数指定设备名、别名或 deviceId（可用：${devices.map((d) => `${d.deviceName}${d.alias ? `[${d.alias}]` : ""}(${d.deviceId}, ${d.isOnline ? "在线" : "离线"})`).join("；")}）。`,
      candidates,
    };
  }

  private dispatchJobExecution(params: {
    source: "model" | "app";
    cliPath: string;
    job: UuJobRecord;
    command: string;
    mode: UuExecMode;
    cwd?: string;
    env?: Record<string, string>;
    timeoutSec: number;
    maxBytes: number;
    decisionTag: "allowed" | "approved";
  }): void {
    const {
      source,
      cliPath,
      job,
      command,
      mode,
      cwd,
      env,
      timeoutSec,
      maxBytes,
      decisionTag,
    } = params;

    const controller = new AbortController();
    this.jobs.registerAbort(job.id, () => controller.abort());
    this.jobs.updateJob(job.id, { status: "queued" });

    const startMs = Date.now();

    void (async () => {
      try {
        const res = await this.pool.execStreaming({
          cliPath,
          deviceId: job.deviceId,
          sessionName: job.session,
          shell: job.shell,
          command,
          mode,
          cwd,
          env,
          hardTimeoutSec: timeoutSec,
          maxBytes,
          abortSignal: controller.signal,
          onStarted: ({ sessionRecreated }) => {
            this.jobs.updateJob(job.id, {
              status: "running",
              startedAt: Date.now(),
              sessionRecreated,
            });
            this.updateLocalSessionCache(job.deviceId, job.session, job.shell, true);
          },
          onOutputChunk: (chunk) => {
            this.jobs.appendOutput(job.id, chunk);
          },
        });

        const finalStatus: UuJobStatus =
          res.status === "completed"
            ? res.exitCode === 0
              ? "completed"
              : "failed"
            : res.status === "cancelled"
              ? "cancelled"
              : res.status === "timeout"
                ? "timeout"
                : "failed";

        this.jobs.markTerminal(job.id, {
          status: finalStatus,
          exitCode: res.exitCode,
          resultCwd: res.cwd,
          sessionRecreated: res.sessionRecreated,
          error: res.error,
        });

        this.policy.recordAudit({
          source,
          deviceId: job.deviceId,
          deviceName: job.deviceName,
          action: "exec",
          session: job.session,
          jobId: job.id,
          command,
          decision:
            finalStatus === "timeout"
              ? "timeout"
              : finalStatus === "cancelled"
                ? "cancelled"
                : res.status === "completed"
                  ? decisionTag
                  : "failed",
          exitCode: res.exitCode,
          outputPreview: res.output || res.error,
          reason: res.error,
          durationMs: Date.now() - startMs,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.jobs.markTerminal(job.id, {
          status: "failed",
          exitCode: null,
          error: msg,
        });
        this.policy.recordAudit({
          source,
          deviceId: job.deviceId,
          deviceName: job.deviceName,
          action: "exec",
          session: job.session,
          jobId: job.id,
          command,
          decision: "failed",
          reason: msg,
          durationMs: Date.now() - startMs,
        });
      }
    })();
  }

  async handleDevicesOp(args: UuDevicesOpArgs): Promise<{
    ok: boolean;
    op: string;
    message: string;
    snapshot: UuSnapshot;
    sessions?: UuSessionInfo[];
  }> {
    const op = args.op ?? "list";

    if (op === "list") {
      const snap = await this.refreshEnvironment(Boolean(args.refresh));
      return {
        ok: true,
        op,
        message: "ok",
        snapshot: snap,
      };
    }

    if (op === "alias") {
      const resolved = await this.resolveTargetDevice(args.device);
      if (!resolved.ok) {
        return {
          ok: false,
          op,
          message: resolved.error,
          snapshot: this.getCachedSnapshot(),
        };
      }
      this.policy.setAlias(resolved.device.deviceId, args.alias);
      return {
        ok: true,
        op,
        message: args.alias?.trim()
          ? `已将设备 ${resolved.device.deviceName} (${resolved.device.deviceId}) 别名设为「${args.alias.trim()}」`
          : `已清除设备 ${resolved.device.deviceName} 的别名`,
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (op === "default") {
      if (!args.device) {
        this.policy.setDefaultDevice(undefined);
        return {
          ok: true,
          op,
          message: "已清除默认远端设备",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const resolved = await this.resolveTargetDevice(args.device);
      if (!resolved.ok) {
        return {
          ok: false,
          op,
          message: resolved.error,
          snapshot: this.getCachedSnapshot(),
        };
      }
      this.policy.setDefaultDevice(resolved.device.deviceId);
      return {
        ok: true,
        op,
        message: `已将 ${resolved.device.deviceName} (${resolved.device.deviceId}) 设为默认远端设备`,
        snapshot: this.getCachedSnapshot(),
      };
    }

    // info or close_session
    const ready = await this.ensureCliReady();
    if (!ready.ok) {
      return {
        ok: false,
        op,
        message: ready.error,
        snapshot: this.getCachedSnapshot(),
      };
    }
    const resolved = await this.resolveTargetDevice(args.device);
    if (!resolved.ok) {
      return {
        ok: false,
        op,
        message: resolved.error,
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (op === "info") {
      const sessions = await this.refreshDeviceSessions(
        ready.cliPath,
        resolved.device.deviceId,
      );
      return {
        ok: true,
        op,
        message: `设备 ${resolved.device.deviceName} (${resolved.device.deviceId}) · ${resolved.device.platform} · ${resolved.device.isOnline ? "在线" : "离线"} · 会话数 ${sessions.length}`,
        snapshot: this.getCachedSnapshot(),
        sessions,
      };
    }

    // close_session
    const policyRes = this.policy.evaluateModelAccess({
      deviceId: resolved.device.deviceId,
      action: "kill",
    });
    if (policyRes.decision !== "allowed") {
      return {
        ok: false,
        op,
        message: policyRes.reason,
        snapshot: this.getCachedSnapshot(),
      };
    }
    const shell = normalizeShellForDevice(undefined, resolved.device.platform);
    const sessionName = validateSessionName(
      args.session || defaultManagedSessionName(shell),
    );
    const killed = await this.pool.killSession(
      ready.cliPath,
      resolved.device.deviceId,
      sessionName,
    );
    if (killed.ok) {
      this.updateLocalSessionCache(resolved.device.deviceId, sessionName, shell, false);
    }
    return {
      ok: killed.ok,
      op,
      message: killed.ok
        ? `已关闭远端会话 ${sessionName}`
        : killed.error || "关闭会话失败",
      snapshot: this.getCachedSnapshot(),
    };
  }

  async handleExec(
    args: UuExecToolArgs,
    opts?: { legacyDefaultSession?: boolean },
  ): Promise<UuExecToolResult> {
    const command = args.command ?? "";
    if (!command.trim()) {
      return {
        ok: false,
        status: "failed",
        error: "uu_exec 需要提供非空 command",
      };
    }

    const ready = await this.ensureCliReady();
    if (!ready.ok) {
      return {
        ok: false,
        status: "failed",
        error: ready.error,
      };
    }

    const resolved = await this.resolveTargetDevice(args.device);
    if (!resolved.ok) {
      return {
        ok: false,
        status: "failed",
        error: resolved.error,
        candidates: resolved.candidates,
      };
    }

    const dev = resolved.device;
    let shell: UuShell;
    let sessionName: string;
    try {
      shell = validateShell(
        args.shell,
        normalizeShellForDevice(undefined, dev.platform),
      );
      sessionName = validateSessionName(
        args.session ||
          (opts?.legacyDefaultSession
            ? DEFAULT_LEGACY_SESSION_NAME
            : defaultManagedSessionName(shell)),
      );
    } catch (err) {
      return {
        ok: false,
        status: "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const mode: UuExecMode =
      shell === "cmd" ? "isolated" : (args.mode ?? "persistent");
    const timeoutSec = Math.max(3, Math.min(3600, args.timeoutSec ?? 600));
    const maxBytes = Math.max(512, Math.min(262144, args.maxBytes ?? DEFAULT_EXEC_MAX_BYTES));
    const waitMs = Math.max(
      0,
      Math.min(MAX_EXEC_WAIT_MS, args.waitMs ?? DEFAULT_EXEC_WAIT_MS),
    );

    const policyRes = this.policy.evaluateModelAccess({
      deviceId: dev.deviceId,
      action: "exec",
      command,
    });

    if (policyRes.decision === "denied") {
      this.policy.recordAudit({
        source: "model",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        action: "exec",
        session: sessionName,
        command,
        decision: "denied",
        reason: policyRes.reason,
      });
      return {
        ok: false,
        status: "denied",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        session: sessionName,
        shell,
        mode,
        error: policyRes.reason,
      };
    }

    // Fail fast if device is offline (never wait 18s for ConPTY handshake)
    if (!dev.isOnline) {
      return {
        ok: false,
        status: "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        session: sessionName,
        shell,
        mode,
        error: `设备 ${dev.deviceName} (${dev.deviceId}) 当前离线，无法执行命令。`,
      };
    }

    if (policyRes.decision === "pending") {
      // Check deduplication first so repeated calls reuse the same pendingId + jobId
      const existingPending = this.policy
        .getPending(this.onPendingExpired)
        .find(
          (p) =>
            p.deviceId === dev.deviceId &&
            p.session === sessionName &&
            p.action === "exec" &&
            (p.command || "").trim() === command.trim(),
        );
      if (existingPending) {
        const job = this.jobs.getJob(existingPending.jobId);
        return {
          ok: false,
          status: "pending_approval",
          jobId: existingPending.jobId,
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          session: sessionName,
          shell,
          mode,
          pending: this.toPendingView(existingPending),
          watchCommand: this.makeWatchCommand(
            job?.watchId || `uu_${existingPending.jobId}`,
            Math.max(timeoutSec + 300, 960),
          ),
          error: `操作已在待审批队列 (${existingPending.id})：${existingPending.reason}。请调用 uu_approval({ pendingId: "${existingPending.id}" }) 弹出审批卡，不要重复提交同一指令。`,
        };
      }

      const job = this.jobs.createJob({
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        session: sessionName,
        shell,
        mode,
        command,
        cwd: args.cwd,
        status: "pending_approval",
        dangerous: policyRes.dangerous,
      });
      const { item: pending, deduplicated } = this.policy.enqueuePending(
        {
          jobId: job.id,
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          action: "exec",
          session: sessionName,
          shell,
          mode,
          command,
          cwd: args.cwd,
          env: args.env,
          timeoutSec,
          maxBytes,
          reason: policyRes.reason,
          dangerous: policyRes.dangerous,
        },
        this.onPendingExpired,
      );
      if (!deduplicated) {
        this.notifyHighRiskPending(pending);
      }
      this.jobs.updateJob(job.id, { pendingId: pending.id });
      this.policy.recordAudit({
        source: "model",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        action: "exec",
        session: sessionName,
        jobId: job.id,
        command,
        decision: "pending",
        reason: policyRes.reason,
      });

      return {
        ok: false,
        status: "pending_approval",
        jobId: job.id,
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        session: sessionName,
        shell,
        mode,
        pending: this.toPendingView(pending),
        watchCommand: this.makeWatchCommand(
          job.watchId,
          Math.max(timeoutSec + 300, 960),
        ),
        error: `操作已进入待审批队列 (${pending.id})：${pending.reason}。请调用 uu_approval({ pendingId: "${pending.id}" }) 在对话中弹出审批卡（并可后台挂载 watchCommand 等待结果），不要重复提交。`,
      };
    }

    // Allowed: create job and run asynchronously, awaiting up to waitMs
    const job = this.jobs.createJob({
      deviceId: dev.deviceId,
      deviceName: dev.deviceName,
      session: sessionName,
      shell,
      mode,
      command,
      cwd: args.cwd,
      status: "queued",
    });

    this.dispatchJobExecution({
      source: "model",
      cliPath: ready.cliPath,
      job,
      command,
      mode,
      cwd: args.cwd,
      env: args.env,
      timeoutSec,
      maxBytes,
      decisionTag: "allowed",
    });

    const afterWait = await this.jobs.waitForJob(job.id, waitMs);
    const cur = afterWait ?? job;
    const formatted = this.jobs.getFormattedOutput(job.id, maxBytes);
    const durationMs =
      (cur.finishedAt ?? Date.now()) - (cur.startedAt ?? cur.createdAt);

    if (isTerminalJobStatus(cur.status)) {
      return {
        ok: cur.status === "completed" && cur.exitCode === 0,
        status: cur.status,
        jobId: cur.id,
        deviceId: cur.deviceId,
        deviceName: cur.deviceName,
        session: cur.session,
        shell: cur.shell,
        mode: cur.mode,
        exitCode: cur.exitCode,
        cwd: cur.resultCwd,
        output: formatted.text,
        truncated: formatted.truncated,
        totalBytes: formatted.totalBytes,
        durationMs,
        sessionRecreated: cur.sessionRecreated,
        error: cur.error,
      };
    }

    return {
      ok: true,
      status: cur.status,
      jobId: cur.id,
      deviceId: cur.deviceId,
      deviceName: cur.deviceName,
      session: cur.session,
      shell: cur.shell,
      mode: cur.mode,
      output: formatted.text,
      truncated: formatted.truncated,
      totalBytes: formatted.totalBytes,
      durationMs,
      watchCommand: this.makeWatchCommand(cur.watchId, timeoutSec + 60),
    };
  }

  async handleJobOp(args: UuJobToolArgs): Promise<UuJobToolResult> {
    if (args.op === "list") {
      let deviceId: string | undefined;
      if (args.device) {
        const res = await this.resolveTargetDevice(args.device);
        if (res.ok) deviceId = res.device.deviceId;
      }
      return {
        ok: true,
        op: "list",
        jobs: this.jobs.getRecentJobs(deviceId, 20),
      };
    }

    if (!args.jobId) {
      return {
        ok: false,
        op: args.op,
        error: `uu_job op="${args.op}" 需要提供 jobId`,
      };
    }

    const existing = this.jobs.getJob(args.jobId);
    if (!existing) {
      return {
        ok: false,
        op: args.op,
        jobId: args.jobId,
        error: `未找到作业 ${args.jobId}`,
      };
    }

    if (args.op === "read") {
      const maxBytes = Math.max(512, Math.min(262144, args.maxBytes ?? 16384));
      const offset = Math.max(0, args.offset ?? 0);
      const readRes = this.jobs.readOutput(existing.id, offset, maxBytes);
      return {
        ok: true,
        op: "read",
        jobId: existing.id,
        status: existing.status,
        deviceId: existing.deviceId,
        deviceName: existing.deviceName,
        session: existing.session,
        shell: existing.shell,
        exitCode: existing.exitCode,
        cwd: existing.resultCwd,
        output: readRes.text,
        truncated: !readRes.eof,
        offset: readRes.offset,
        nextOffset: readRes.nextOffset,
        totalBytes: readRes.totalBytes,
        eof: readRes.eof,
        error: existing.error,
      };
    }

    if (args.op === "cancel") {
      if (isTerminalJobStatus(existing.status)) {
        return {
          ok: true,
          op: "cancel",
          jobId: existing.id,
          status: existing.status,
          deviceId: existing.deviceId,
          deviceName: existing.deviceName,
          session: existing.session,
          output: `作业 ${existing.id} 已处于终态 (${existing.status})`,
        };
      }
      if (existing.status === "pending_approval" && existing.pendingId) {
        this.policy.resolvePending(existing.pendingId, "rejected");
        this.jobs.markTerminal(existing.id, {
          status: "cancelled",
          error: "作业在审批前已取消",
        });
        return {
          ok: true,
          op: "cancel",
          jobId: existing.id,
          status: "cancelled",
          deviceId: existing.deviceId,
          deviceName: existing.deviceName,
          session: existing.session,
          output: `已取消待审批作业 ${existing.id}`,
        };
      }

      const triggered = this.jobs.triggerAbort(existing.id);
      if (!triggered) {
        this.jobs.markTerminal(existing.id, {
          status: "cancelled",
          error: "作业已取消",
        });
      }
      const after = await this.jobs.waitForJob(existing.id, 4000);
      const cur = after ?? existing;
      const formatted = this.jobs.getFormattedOutput(cur.id, 4096);
      return {
        ok: true,
        op: "cancel",
        jobId: cur.id,
        status: cur.status,
        deviceId: cur.deviceId,
        deviceName: cur.deviceName,
        session: cur.session,
        exitCode: cur.exitCode,
        output: formatted.text || `已发送取消指令 (${cur.status})`,
        error: cur.error,
      };
    }

    // op === "wait"
    const waitMs = Math.max(0, Math.min(MAX_EXEC_WAIT_MS, args.waitMs ?? 25000));
    const maxBytes = Math.max(512, Math.min(262144, args.maxBytes ?? DEFAULT_EXEC_MAX_BYTES));
    const after = await this.jobs.waitForJob(existing.id, waitMs);
    const cur = after ?? existing;
    const formatted = this.jobs.getFormattedOutput(cur.id, maxBytes);
    return {
      ok: isTerminalJobStatus(cur.status) ? cur.status === "completed" && cur.exitCode === 0 : true,
      op: "wait",
      jobId: cur.id,
      status: cur.status,
      deviceId: cur.deviceId,
      deviceName: cur.deviceName,
      session: cur.session,
      shell: cur.shell,
      exitCode: cur.exitCode,
      cwd: cur.resultCwd,
      output: formatted.text,
      truncated: formatted.truncated,
      totalBytes: formatted.totalBytes,
      watchCommand: isTerminalJobStatus(cur.status)
        ? undefined
        : this.makeWatchCommand(cur.watchId, 600),
      error: cur.error,
    };
  }

  private async runRemoteFileScript<T>(
    cliPath: string,
    deviceId: string,
    shell: UuShell,
    script: string,
  ): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
    const fileShell: UuShell = shell === "cmd" ? "powershell" : shell;
    const sessionName = defaultManagedSessionName(fileShell);
    const res = await this.pool.execStreaming({
      cliPath,
      deviceId,
      sessionName,
      shell: fileShell,
      command: script,
      mode: "isolated",
      hardTimeoutSec: 120,
      maxBytes: 262144,
    });
    if (!res.ok && !res.output) {
      return { ok: false, error: res.error || "远端文件脚本执行失败" };
    }
    const parsed = extractFileJson<T>(res.output);
    if (!parsed) {
      return {
        ok: false,
        error: res.error || `未能解析远端文件操作返回：${res.output.slice(0, 200)}`,
      };
    }
    return { ok: true, data: parsed };
  }

  private async executeFileOpCore(
    cliPath: string,
    dev: UuDeviceInfo,
    shell: UuShell,
    args: UuFileToolArgs,
  ): Promise<UuFileToolResult> {
    const remotePath = (args.path || "").trim();
    const fileShell: UuShell = shell === "cmd" ? "powershell" : shell;
    const isWin = fileShell === "powershell";

    if (args.op === "stat") {
      const r = await this.runRemoteFileScript<RemoteStatData>(
        cliPath,
        dev.deviceId,
        fileShell,
        buildStatScript(fileShell, remotePath),
      );
      if (!r.ok) {
        return {
          ok: false,
          op: "stat",
          status: "failed",
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          path: remotePath,
          error: r.error,
        };
      }
      return {
        ok: true,
        op: "stat",
        status: "completed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        exists: r.data.exists,
        isDirectory: r.data.isDirectory,
        size: r.data.size,
        mtimeMs: r.data.mtimeMs,
        sha256: r.data.sha256,
      };
    }

    if (args.op === "list") {
      const r = await this.runRemoteFileScript<RemoteListData>(
        cliPath,
        dev.deviceId,
        fileShell,
        buildListScript(fileShell, remotePath),
      );
      if (!r.ok) {
        return {
          ok: false,
          op: "list",
          status: "failed",
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          path: remotePath,
          error: r.error,
        };
      }
      return {
        ok: r.data.exists,
        op: "list",
        status: r.data.exists ? "completed" : "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        exists: r.data.exists,
        isDirectory: r.data.isDirectory,
        entries: r.data.entries ?? [],
        truncated: Boolean(r.data.truncated),
        error: r.data.exists ? undefined : `路径不存在：${remotePath}`,
      };
    }

    if (args.op === "read") {
      const offset = Math.max(0, args.offset ?? 0);
      const length = Math.max(
        256,
        Math.min(MAX_READ_BYTES, args.length ?? DEFAULT_READ_BYTES),
      );
      const r = await this.runRemoteFileScript<RemoteReadChunkData>(
        cliPath,
        dev.deviceId,
        fileShell,
        buildReadChunkScript(fileShell, remotePath, offset, length),
      );
      if (!r.ok) {
        return {
          ok: false,
          op: "read",
          status: "failed",
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          path: remotePath,
          error: r.error,
        };
      }
      if (!r.data.exists || r.data.isDirectory || r.data.error) {
        return {
          ok: false,
          op: "read",
          status: "failed",
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          path: remotePath,
          exists: r.data.exists,
          isDirectory: r.data.isDirectory,
          error:
            r.data.error ||
            (!r.data.exists
              ? `远端文件不存在：${remotePath}`
              : `目标是目录：${remotePath}`),
        };
      }
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      const rawBuf = Buffer.from(r.data.b64 || "", "base64");
      const content =
        encoding === "base64" ? (r.data.b64 || "") : rawBuf.toString("utf8");
      const totalBytes = r.data.totalBytes ?? rawBuf.length;
      const actualOffset = r.data.offset ?? offset;
      const nextOffset = actualOffset + rawBuf.length;
      return {
        ok: true,
        op: "read",
        status: "completed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        exists: true,
        isDirectory: false,
        content,
        encoding,
        offset: actualOffset,
        nextOffset,
        totalBytes,
        eof: nextOffset >= totalBytes,
        sha256: r.data.sha256,
      };
    }

    if (args.op === "write" || args.op === "push") {
      let rawBytes: Buffer;
      const writeMode: UuFileWriteMode = args.mode ?? "overwrite";
      if (args.op === "push") {
        if (!args.localPath?.trim()) {
          return {
            ok: false,
            op: "push",
            status: "failed",
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            path: remotePath,
            error: "push 操作需要提供 localPath",
          };
        }
        const localAbs = path.resolve(args.localPath.trim());
        if (!fs.existsSync(localAbs) || fs.statSync(localAbs).isDirectory()) {
          return {
            ok: false,
            op: "push",
            status: "failed",
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            path: remotePath,
            localPath: localAbs,
            error: `本地文件不存在或是目录：${localAbs}`,
          };
        }
        const stat = fs.statSync(localAbs);
        if (stat.size > MAX_TRANSFER_BYTES) {
          return {
            ok: false,
            op: "push",
            status: "failed",
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            path: remotePath,
            localPath: localAbs,
            error: `文件超过单次传输上限 (${MAX_TRANSFER_BYTES} bytes)`,
          };
        }
        rawBytes = fs.readFileSync(localAbs);
      } else {
        const enc = args.encoding === "base64" ? "base64" : "utf8";
        rawBytes = Buffer.from(args.content ?? "", enc);
        if (rawBytes.length > MAX_TRANSFER_BYTES) {
          return {
            ok: false,
            op: "write",
            status: "failed",
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            path: remotePath,
            error: `写入内容超过上限 (${MAX_TRANSFER_BYTES} bytes)`,
          };
        }
      }

      const expectedSha = crypto.createHash("sha256").update(rawBytes).digest("hex");
      const tmpToken = crypto.randomBytes(4).toString("hex");
      const tempPath = isWin
        ? `${remotePath}.uu_tmp_${tmpToken}`
        : `${remotePath}.uu_tmp_${tmpToken}`;

      // Stream in PUSH_CHUNK_BYTES chunks (always write at least 1 chunk for empty files)
      const totalChunks = Math.max(1, Math.ceil(rawBytes.length / PUSH_CHUNK_BYTES));
      for (let i = 0; i < totalChunks; i++) {
        const slice = rawBytes.subarray(
          i * PUSH_CHUNK_BYTES,
          (i + 1) * PUSH_CHUNK_BYTES,
        );
        const w = await this.runRemoteFileScript<RemoteWriteChunkData>(
          cliPath,
          dev.deviceId,
          fileShell,
          buildWriteChunkScript(
            fileShell,
            tempPath,
            slice.toString("base64"),
            i > 0,
          ),
        );
        if (!w.ok || !w.data.ok) {
          return {
            ok: false,
            op: args.op,
            status: "failed",
            deviceId: dev.deviceId,
            deviceName: dev.deviceName,
            path: remotePath,
            localPath: args.localPath,
            error: w.ok ? w.data.error || "远端分块写入失败" : w.error,
          };
        }
      }

      const fin = await this.runRemoteFileScript<RemoteFinalizeWriteData>(
        cliPath,
        dev.deviceId,
        fileShell,
        buildFinalizeWriteScript(
          fileShell,
          tempPath,
          remotePath,
          writeMode,
          expectedSha,
        ),
      );
      if (!fin.ok || !fin.data.ok) {
        return {
          ok: false,
          op: args.op,
          status: "failed",
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          path: remotePath,
          localPath: args.localPath,
          error: fin.ok ? fin.data.error || "远端提交写入失败" : fin.error,
        };
      }
      return {
        ok: true,
        op: args.op,
        status: "completed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        localPath: args.localPath ? path.resolve(args.localPath.trim()) : undefined,
        size: fin.data.size ?? rawBytes.length,
        sha256: fin.data.sha256 ?? expectedSha,
      };
    }

    // pull (remote -> local)
    if (!args.localPath?.trim()) {
      return {
        ok: false,
        op: "pull",
        status: "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        error: "pull 操作需要提供 localPath",
      };
    }
    const localAbs = path.resolve(args.localPath.trim());
    const st = await this.runRemoteFileScript<RemoteStatData>(
      cliPath,
      dev.deviceId,
      fileShell,
      buildStatScript(fileShell, remotePath),
    );
    if (!st.ok || !st.data.exists || st.data.isDirectory) {
      return {
        ok: false,
        op: "pull",
        status: "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        localPath: localAbs,
        error: !st.ok
          ? st.error
          : !st.data.exists
            ? `远端文件不存在：${remotePath}`
            : `远端目标是目录：${remotePath}`,
      };
    }
    const total = st.data.size ?? 0;
    if (total > MAX_TRANSFER_BYTES) {
      return {
        ok: false,
        op: "pull",
        status: "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        localPath: localAbs,
        error: `远端文件 (${total} bytes) 超过单次拉取上限 (${MAX_TRANSFER_BYTES} bytes)`,
      };
    }

    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < total || (total === 0 && chunks.length === 0)) {
      const r = await this.runRemoteFileScript<RemoteReadChunkData>(
        cliPath,
        dev.deviceId,
        fileShell,
        buildReadChunkScript(fileShell, remotePath, offset, PULL_CHUNK_BYTES),
      );
      if (!r.ok || !r.data.exists || r.data.error) {
        return {
          ok: false,
          op: "pull",
          status: "failed",
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          path: remotePath,
          localPath: localAbs,
          error: r.ok ? r.data.error || "分块读取远端文件失败" : r.error,
        };
      }
      const buf = Buffer.from(r.data.b64 || "", "base64");
      chunks.push(buf);
      offset += buf.length;
      if (buf.length === 0 || offset >= total) break;
    }

    const fullBuf = Buffer.concat(chunks);
    const actualSha = crypto.createHash("sha256").update(fullBuf).digest("hex");
    if (st.data.sha256 && st.data.sha256 !== actualSha) {
      return {
        ok: false,
        op: "pull",
        status: "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        localPath: localAbs,
        error: `拉取校验失败：远端 SHA-256=${st.data.sha256}，本地=${actualSha}`,
      };
    }

    fs.mkdirSync(path.dirname(localAbs), { recursive: true });
    const tmpLocal = `${localAbs}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpLocal, fullBuf);
    fs.renameSync(tmpLocal, localAbs);

    return {
      ok: true,
      op: "pull",
      status: "completed",
      deviceId: dev.deviceId,
      deviceName: dev.deviceName,
      path: remotePath,
      localPath: localAbs,
      size: fullBuf.length,
      sha256: actualSha,
    };
  }

  async handleFileOp(args: UuFileToolArgs): Promise<UuFileToolResult> {
    const remotePath = (args.path || "").trim();
    if (!remotePath) {
      return {
        ok: false,
        op: args.op,
        status: "failed",
        path: "",
        error: "uu_file 需要提供非空 path",
      };
    }

    const ready = await this.ensureCliReady();
    if (!ready.ok) {
      return {
        ok: false,
        op: args.op,
        status: "failed",
        path: remotePath,
        error: ready.error,
      };
    }

    const resolved = await this.resolveTargetDevice(args.device);
    if (!resolved.ok) {
      return {
        ok: false,
        op: args.op,
        status: "failed",
        path: remotePath,
        error: resolved.error,
      };
    }

    const dev = resolved.device;
    const shell = normalizeShellForDevice(undefined, dev.platform);
    const sessionName = defaultManagedSessionName(
      shell === "cmd" ? "powershell" : shell,
    );
    const isWrite = args.op === "write" || args.op === "push";

    const policyRes = this.policy.evaluateModelAccess({
      deviceId: dev.deviceId,
      action: isWrite ? "exec" : "read",
      remotePath,
      isFileWrite: isWrite,
    });

    if (policyRes.decision === "denied") {
      this.policy.recordAudit({
        source: "model",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        action: isWrite ? "exec" : "read",
        session: sessionName,
        command: `[uu_file ${args.op}] ${remotePath}`,
        decision: "denied",
        reason: policyRes.reason,
      });
      return {
        ok: false,
        op: args.op,
        status: "denied",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        error: policyRes.reason,
      };
    }

    if (!dev.isOnline) {
      return {
        ok: false,
        op: args.op,
        status: "failed",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        error: `设备 ${dev.deviceName} (${dev.deviceId}) 当前离线。`,
      };
    }

    if (policyRes.decision === "pending") {
      const cmdDesc =
        args.op === "push"
          ? `[uu_file push] ${args.localPath || ""} -> ${remotePath}`
          : `[uu_file write (${args.mode ?? "overwrite"})] ${remotePath}`;
      const job = this.jobs.createJob({
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        session: sessionName,
        shell,
        mode: "isolated",
        command: cmdDesc,
        status: "pending_approval",
        dangerous: policyRes.dangerous,
      });
      const { item: pending, deduplicated } = this.policy.enqueuePending(
        {
          jobId: job.id,
          deviceId: dev.deviceId,
          deviceName: dev.deviceName,
          action: "exec",
          session: sessionName,
          shell,
          mode: "isolated",
          command: cmdDesc,
          fileOp: args.op,
          filePath: remotePath,
          fileContent: args.content,
          fileEncoding: args.encoding,
          fileMode: args.mode,
          localPath: args.localPath,
          reason: policyRes.reason,
          dangerous: policyRes.dangerous,
        },
        this.onPendingExpired,
      );
      if (!deduplicated) {
        this.notifyHighRiskPending(pending);
      }
      this.jobs.updateJob(job.id, { pendingId: pending.id });
      this.policy.recordAudit({
        source: "model",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        action: "exec",
        session: sessionName,
        jobId: job.id,
        command: cmdDesc,
        decision: "pending",
        reason: policyRes.reason,
      });
      return {
        ok: false,
        op: args.op,
        status: "pending_approval",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        path: remotePath,
        jobId: job.id,
        pending: this.toPendingView(pending),
        watchCommand: this.makeWatchCommand(job.watchId, 960),
        error: `文件写入已进入待审批队列 (${pending.id})：${pending.reason}。请调用 uu_approval({ pendingId: "${pending.id}" }) 弹出审批卡。`,
      };
    }

    const startMs = Date.now();
    const result = await this.executeFileOpCore(ready.cliPath, dev, shell, args);
    if (isWrite || args.op === "pull") {
      this.policy.recordAudit({
        source: "model",
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        action: isWrite ? "exec" : "read",
        session: sessionName,
        command: `[uu_file ${args.op}] ${remotePath}`,
        decision: result.ok ? "allowed" : "failed",
        reason: result.error,
        durationMs: Date.now() - startMs,
      });
    }
    return result;
  }

  getPendingForApproval(pendingId: string): UuApprovalCardResult {
    const item = this.policy.getPendingById(pendingId, this.onPendingExpired);
    if (!item) {
      return {
        ok: false,
        viewType: "uu_approval",
        pendingId,
        found: false,
        error: `待审批请求 ${pendingId} 不存在、已处理或已过期。`,
      };
    }
    return {
      ok: true,
      viewType: "uu_approval",
      pendingId: item.id,
      found: true,
      deviceId: item.deviceId,
      deviceName: item.deviceName,
      session: item.session,
      shell: item.shell,
      action: item.action,
      jobId: item.jobId,
      pending: this.toPendingView(item),
    };
  }

  /**
   * Legacy `uu_term` compatibility handler.
   */
  async handleModelTerm(args: UuTermToolArgs): Promise<UuTermToolResult> {
    if (args.action === "exec") {
      const execRes = await this.handleExec(
        {
          device: args.deviceId,
          session: args.session,
          command: args.command ?? "",
          shell: args.shell,
          timeoutSec: args.timeoutSec,
          maxBytes: args.maxBytes ?? 32768,
          waitMs: MAX_EXEC_WAIT_MS,
        },
        { legacyDefaultSession: true },
      );
      return {
        ok: execRes.ok,
        action: "exec",
        deviceId: execRes.deviceId || args.deviceId || "",
        deviceName: execRes.deviceName,
        session: execRes.session || args.session || DEFAULT_LEGACY_SESSION_NAME,
        jobId: execRes.jobId,
        exitCode: execRes.exitCode,
        cwd: execRes.cwd,
        output: execRes.output,
        truncated: execRes.truncated,
        remoteMayStillBeRunning: execRes.remoteMayStillBeRunning,
        pending: execRes.pending,
        watchCommand: execRes.watchCommand,
        error: execRes.error,
      };
    }

    const ready = await this.ensureCliReady();
    if (!ready.ok) {
      return {
        ok: false,
        action: args.action,
        deviceId: args.deviceId || "",
        session: args.session || DEFAULT_LEGACY_SESSION_NAME,
        error: ready.error,
      };
    }

    const resolved = await this.resolveTargetDevice(args.deviceId);
    if (!resolved.ok) {
      return {
        ok: false,
        action: args.action,
        deviceId: args.deviceId || "",
        session: args.session || DEFAULT_LEGACY_SESSION_NAME,
        error: resolved.error,
      };
    }

    const dev = resolved.device;
    const deviceId = dev.deviceId;
    const deviceName = dev.deviceName;
    let sessionName: string;
    let shell: UuShell;
    try {
      sessionName = validateSessionName(
        args.session || DEFAULT_LEGACY_SESSION_NAME,
      );
      shell = validateShell(
        args.shell,
        normalizeShellForDevice(undefined, dev.platform),
      );
    } catch (err) {
      return {
        ok: false,
        action: args.action,
        deviceId,
        deviceName,
        session: args.session || DEFAULT_LEGACY_SESSION_NAME,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const policyRes = this.policy.evaluateModelAccess({
      deviceId,
      action: args.action,
      command: args.command,
    });

    if (policyRes.decision === "denied") {
      this.policy.recordAudit({
        source: "model",
        deviceId,
        deviceName,
        action: args.action,
        session: sessionName,
        decision: "denied",
        reason: policyRes.reason,
      });
      return {
        ok: false,
        action: args.action,
        deviceId,
        deviceName,
        session: sessionName,
        error: policyRes.reason,
      };
    }

    if (policyRes.decision === "pending") {
      const job = this.jobs.createJob({
        deviceId,
        deviceName,
        session: sessionName,
        shell,
        mode: "persistent",
        command: `${args.action}${args.newName ? ` -> ${args.newName}` : ""}`,
        status: "pending_approval",
        dangerous: policyRes.dangerous,
      });
      const { item: pending } = this.policy.enqueuePending(
        {
          jobId: job.id,
          deviceId,
          deviceName,
          action: args.action,
          session: sessionName,
          shell,
          newName: args.newName,
          reason: policyRes.reason,
          dangerous: policyRes.dangerous,
        },
        this.onPendingExpired,
      );
      this.jobs.updateJob(job.id, { pendingId: pending.id });
      this.policy.recordAudit({
        source: "model",
        deviceId,
        deviceName,
        action: args.action,
        session: sessionName,
        jobId: job.id,
        decision: "pending",
        reason: policyRes.reason,
      });
      return {
        ok: false,
        action: args.action,
        deviceId,
        deviceName,
        session: sessionName,
        jobId: job.id,
        pending: this.toPendingView(pending),
        watchCommand: this.makeWatchCommand(job.watchId, 960),
        error: `操作已进入待审批队列 (${pending.id})：${pending.reason}。请调用 uu_approval({ pendingId: "${pending.id}" }) 弹出审批卡。`,
      };
    }

    return this.executeNonExecCoreAction(
      "model",
      ready.cliPath,
      { ...args, deviceId, session: sessionName, shell },
      deviceName,
      "allowed",
    );
  }

  private async executeNonExecCoreAction(
    source: "model" | "app",
    cliPath: string,
    args: UuTermToolArgs & { deviceId: string; session: string; shell: UuShell },
    deviceName: string,
    decisionTag: "allowed" | "approved",
  ): Promise<UuTermToolResult> {
    const { deviceId, session: sessionName, shell } = args;
    const startMs = Date.now();

    if (args.action === "ls") {
      const res = await listUuSessions(cliPath, deviceId);
      if (res.ok) {
        const localActive = new Set(this.pool.getActiveSessionNames(deviceId));
        const sessions = res.sessions.map((s) => ({
          ...s,
          managed: localActive.has(s.name),
        }));
        this.cachedSessionsByDevice[deviceId] = sessions;
        return {
          ok: true,
          action: "ls",
          deviceId,
          deviceName,
          session: sessionName,
          sessions,
        };
      }
      return {
        ok: false,
        action: "ls",
        deviceId,
        deviceName,
        session: sessionName,
        error: res.error,
      };
    }

    if (args.action === "read") {
      const ring = this.pool.readRing(
        deviceId,
        sessionName,
        args.maxBytes ?? 16384,
      );
      if (!ring.connected) {
        return {
          ok: true,
          action: "read",
          deviceId,
          deviceName,
          session: sessionName,
          output: "(该会话尚未在本插件本地挂载；请先执行 uu_exec 或 new)",
          truncated: false,
        };
      }
      return {
        ok: true,
        action: "read",
        deviceId,
        deviceName,
        session: sessionName,
        output: ring.output,
        truncated: ring.truncated,
      };
    }

    if (args.action === "new") {
      const opened = await this.pool.ensureSession(
        cliPath,
        deviceId,
        sessionName,
        shell,
      );
      if (opened.ok) {
        this.updateLocalSessionCache(deviceId, sessionName, shell, true);
      }
      this.policy.recordAudit({
        source,
        deviceId,
        deviceName,
        action: "new",
        session: sessionName,
        decision: opened.ok ? decisionTag : "failed",
        reason: opened.ok ? `shell=${shell}` : opened.error,
        durationMs: Date.now() - startMs,
      });
      return {
        ok: opened.ok,
        action: "new",
        deviceId,
        deviceName,
        session: sessionName,
        output: opened.ok ? `会话 ${sessionName} (${shell}) 已就绪` : undefined,
        error: opened.error,
      };
    }

    if (args.action === "kill") {
      const killed = await this.pool.killSession(cliPath, deviceId, sessionName);
      if (killed.ok) {
        this.updateLocalSessionCache(deviceId, sessionName, shell, false);
      }
      this.policy.recordAudit({
        source,
        deviceId,
        deviceName,
        action: "kill",
        session: sessionName,
        decision: killed.ok ? decisionTag : "failed",
        reason: killed.error,
        durationMs: Date.now() - startMs,
      });
      return {
        ok: killed.ok,
        action: "kill",
        deviceId,
        deviceName,
        session: sessionName,
        output: killed.ok ? `已终止会话 ${sessionName}` : undefined,
        error: killed.error,
      };
    }

    // rename
    if (!args.newName) {
      return {
        ok: false,
        action: "rename",
        deviceId,
        deviceName,
        session: sessionName,
        error: "rename 操作需要提供 newName 参数",
      };
    }
    const renamed = await this.pool.renameSession(
      cliPath,
      deviceId,
      sessionName,
      args.newName,
    );
    if (renamed.ok) {
      this.updateLocalSessionCache(deviceId, sessionName, shell, false);
      this.updateLocalSessionCache(deviceId, args.newName, shell, true);
    }
    this.policy.recordAudit({
      source,
      deviceId,
      deviceName,
      action: "rename",
      session: `${sessionName} -> ${args.newName}`,
      decision: renamed.ok ? decisionTag : "failed",
      reason: renamed.error,
      durationMs: Date.now() - startMs,
    });
    return {
      ok: renamed.ok,
      action: "rename",
      deviceId,
      deviceName,
      session: args.newName,
      output: renamed.ok ? `会话已重命名为 ${args.newName}` : undefined,
      error: renamed.error,
    };
  }

  async handleAppAct(params: {
    op:
      | "refresh"
      | "new"
      | "exec"
      | "kill"
      | "rename"
      | "approve"
      | "reject"
      | "toggle_allow"
      | "cancel_job"
      | "set_default"
      | "read_job"
      | "revoke_trust"
      | "set_alias";
    deviceId?: string;
    session?: string;
    command?: string;
    shell?: UuShell;
    newName?: string;
    pendingId?: string;
    alsoAllowDevice?: boolean;
    trustMinutes?: number;
    alias?: string;
    jobId?: string;
    offset?: number;
  }): Promise<{
    ok: boolean;
    message: string;
    jobId?: string;
    status?: UuJobStatus;
    exitCode?: number | null;
    output?: string;
    snapshot: UuSnapshot;
  }> {
    if (params.op === "refresh") {
      await this.refreshEnvironment(true);
      if (params.deviceId && this.cachedCliPath && this.cachedAvailable) {
        try {
          await this.refreshDeviceSessions(
            this.cachedCliPath,
            validateDeviceId(params.deviceId),
          );
        } catch { }
      }
      return {
        ok: true,
        message: "已刷新 UU 远程状态",
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "toggle_allow") {
      if (!params.deviceId) {
        return {
          ok: false,
          message: "缺少 deviceId",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const id = validateDeviceId(params.deviceId);
      if (this.policy.isAllowedDevice(id)) {
        this.policy.removeFromAllowlist(id);
      } else {
        this.policy.addToAllowlist(id);
      }
      return {
        ok: true,
        message: "已更新设备白名单",
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "set_default") {
      const id = params.deviceId ? validateDeviceId(params.deviceId) : undefined;
      const curDefault = this.policy.getSettings().defaultDevice;
      this.policy.setDefaultDevice(curDefault === id ? undefined : id);
      return {
        ok: true,
        message:
          curDefault === id ? "已取消默认设备" : "已设为默认远端设备",
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "revoke_trust") {
      if (!params.deviceId) {
        return {
          ok: false,
          message: "缺少 deviceId",
          snapshot: this.getCachedSnapshot(),
        };
      }
      this.policy.revokeTempTrust(validateDeviceId(params.deviceId));
      return {
        ok: true,
        message: "已撤销该设备的临时信任",
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "set_alias") {
      if (!params.deviceId) {
        return {
          ok: false,
          message: "缺少 deviceId",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const id = validateDeviceId(params.deviceId);
      this.policy.setAlias(id, params.alias);
      return {
        ok: true,
        message: params.alias?.trim()
          ? `已设置别名「${params.alias.trim()}」`
          : "已清除设备别名",
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "cancel_job") {
      if (!params.jobId) {
        return {
          ok: false,
          message: "缺少 jobId",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const res = await this.handleJobOp({ op: "cancel", jobId: params.jobId });
      return {
        ok: res.ok,
        message: res.output || res.error || "已处理取消请求",
        jobId: res.jobId,
        status: res.status,
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "read_job") {
      if (!params.jobId) {
        return {
          ok: false,
          message: "缺少 jobId",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const res = await this.handleJobOp({
        op: "read",
        jobId: params.jobId,
        offset: params.offset ?? 0,
        maxBytes: 32768,
      });
      return {
        ok: res.ok,
        message: res.ok ? "ok" : res.error || "读取失败",
        jobId: res.jobId,
        status: res.status,
        exitCode: res.exitCode,
        output: res.output,
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "reject") {
      if (!params.pendingId) {
        return {
          ok: false,
          message: "缺少 pendingId",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const item = this.policy.resolvePending(params.pendingId, "rejected");
      if (item) {
        if (item.jobId) {
          this.jobs.markTerminal(item.jobId, {
            status: "rejected",
            error: "用户在面板拒绝执行",
          });
        }
        this.policy.recordAudit({
          source: "app",
          deviceId: item.deviceId,
          deviceName: item.deviceName,
          action: item.action,
          session: item.session,
          jobId: item.jobId,
          command: item.command,
          decision: "rejected",
          reason: "用户拒绝执行",
        });
      }
      return {
        ok: Boolean(item),
        message: item ? "已拒绝待审批请求" : "待审批请求不存在或已处理",
        jobId: item?.jobId,
        status: item ? "rejected" : undefined,
        snapshot: this.getCachedSnapshot(),
      };
    }

    if (params.op === "approve") {
      if (!params.pendingId) {
        return {
          ok: false,
          message: "缺少 pendingId",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const peek = this.policy.getPendingById(
        params.pendingId,
        this.onPendingExpired,
      );
      if (!peek) {
        return {
          ok: false,
          message: "待审批请求不存在、已处理或已过期",
          snapshot: this.getCachedSnapshot(),
        };
      }

      // Re-evaluate hard policies at approval time
      const recheck = this.policy.reevaluateForApproval(peek);
      if (!recheck.ok) {
        this.policy.resolvePending(params.pendingId, "rejected");
        if (peek.jobId) {
          this.jobs.markTerminal(peek.jobId, {
            status: "rejected",
            error: recheck.reason,
          });
        }
        this.policy.recordAudit({
          source: "app",
          deviceId: peek.deviceId,
          deviceName: peek.deviceName,
          action: peek.action,
          session: peek.session,
          jobId: peek.jobId,
          command: peek.command,
          decision: "denied",
          reason: recheck.reason,
        });
        return {
          ok: false,
          message: recheck.reason,
          jobId: peek.jobId,
          status: "rejected",
          snapshot: this.getCachedSnapshot(),
        };
      }

      const item = this.policy.resolvePending(params.pendingId, "approved");
      if (!item) {
        return {
          ok: false,
          message: "待审批请求已被其他操作处理",
          snapshot: this.getCachedSnapshot(),
        };
      }
      if (params.alsoAllowDevice && !item.dangerous) {
        this.policy.addToAllowlist(item.deviceId);
      }
      if (
        typeof params.trustMinutes === "number" &&
        params.trustMinutes > 0 &&
        !item.dangerous
      ) {
        this.policy.grantTempTrust(item.deviceId, params.trustMinutes);
      }

      const ready = await this.ensureCliReady();
      if (!ready.ok) {
        if (item.jobId) {
          this.jobs.markTerminal(item.jobId, {
            status: "failed",
            error: ready.error,
          });
        }
        return {
          ok: false,
          message: ready.error,
          jobId: item.jobId,
          status: "failed",
          snapshot: this.getCachedSnapshot(),
        };
      }

      if (item.fileOp && item.filePath) {
        const dev = this.getDeviceMeta(item.deviceId) ?? {
          deviceId: item.deviceId,
          deviceName: item.deviceName,
          platform: item.shell === "zsh" ? "macOS" : item.shell === "bash" ? "Linux" : "Windows",
          isOnline: true,
          lastSeen: null,
          allowed: this.policy.isAllowedDevice(item.deviceId),
        };
        const fileRes = await this.executeFileOpCore(ready.cliPath, dev, item.shell, {
          op: item.fileOp,
          path: item.filePath,
          content: item.fileContent,
          encoding: item.fileEncoding,
          mode: item.fileMode,
          localPath: item.localPath,
        });
        const outMsg = fileRes.ok
          ? `已批准并完成 ${item.fileOp} (${fileRes.size ?? 0} bytes, sha256=${fileRes.sha256 || "-"})`
          : fileRes.error || "文件操作失败";
        if (item.jobId) {
          this.jobs.appendOutput(item.jobId, outMsg);
          this.jobs.markTerminal(item.jobId, {
            status: fileRes.ok ? "completed" : "failed",
            exitCode: fileRes.ok ? 0 : 1,
            error: fileRes.error,
          });
        }
        this.policy.recordAudit({
          source: "app",
          deviceId: item.deviceId,
          deviceName: item.deviceName,
          action: "exec",
          session: item.session,
          jobId: item.jobId,
          command: item.command,
          decision: fileRes.ok ? "approved" : "failed",
          outputPreview: outMsg,
          reason: fileRes.error,
        });
        return {
          ok: fileRes.ok,
          message: outMsg,
          jobId: item.jobId,
          status: fileRes.ok ? "completed" : "failed",
          exitCode: fileRes.ok ? 0 : 1,
          output: outMsg,
          snapshot: this.getCachedSnapshot(),
        };
      }

      if (item.action === "exec") {
        const job =
          this.jobs.getJob(item.jobId) ??
          this.jobs.createJob({
            deviceId: item.deviceId,
            deviceName: item.deviceName,
            session: item.session,
            shell: item.shell,
            mode: item.mode ?? (item.shell === "cmd" ? "isolated" : "persistent"),
            command: item.command || "",
            cwd: item.cwd,
            status: "queued",
            pendingId: item.id,
            dangerous: item.dangerous,
          });

        this.dispatchJobExecution({
          source: "app",
          cliPath: ready.cliPath,
          job,
          command: item.command || "",
          mode: item.mode ?? (item.shell === "cmd" ? "isolated" : "persistent"),
          cwd: item.cwd,
          env: item.env,
          timeoutSec: item.timeoutSec ?? 600,
          maxBytes: item.maxBytes ?? DEFAULT_EXEC_MAX_BYTES,
          decisionTag: "approved",
        });

        const after = await this.jobs.waitForJob(job.id, DEFAULT_EXEC_WAIT_MS);
        const cur = after ?? job;
        const formatted = this.jobs.getFormattedOutput(cur.id, 2048);
        if (isTerminalJobStatus(cur.status)) {
          const ok = cur.status === "completed" && cur.exitCode === 0;
          return {
            ok,
            message: ok
              ? `已批准并执行完成 (exit=${cur.exitCode ?? 0})`
              : cur.error || `已批准执行结束 (status=${cur.status}, exit=${cur.exitCode ?? "?"})`,
            jobId: cur.id,
            status: cur.status,
            exitCode: cur.exitCode,
            output: formatted.text,
            snapshot: this.getCachedSnapshot(),
          };
        }
        return {
          ok: true,
          message: `已批准并开始后台执行 (${cur.id})`,
          jobId: cur.id,
          status: cur.status,
          output: formatted.text,
          snapshot: this.getCachedSnapshot(),
        };
      }

      // Non-exec pending action
      const nonExecRes = await this.executeNonExecCoreAction(
        "app",
        ready.cliPath,
        {
          deviceId: item.deviceId,
          action: item.action,
          session: item.session,
          shell: item.shell,
          newName: item.newName,
        },
        item.deviceName,
        "approved",
      );
      if (item.jobId) {
        this.jobs.markTerminal(item.jobId, {
          status: nonExecRes.ok ? "completed" : "failed",
          exitCode: nonExecRes.ok ? 0 : 1,
          error: nonExecRes.error,
        });
      }
      return {
        ok: nonExecRes.ok,
        message: nonExecRes.ok
          ? nonExecRes.output || "已批准并完成"
          : nonExecRes.error || "执行失败",
        jobId: item.jobId,
        status: nonExecRes.ok ? "completed" : "failed",
        output: nonExecRes.output,
        snapshot: this.getCachedSnapshot(),
      };
    }

    // Direct UI actions (new, exec, kill, rename)
    if (!params.deviceId) {
      return {
        ok: false,
        message: "缺少 deviceId",
        snapshot: this.getCachedSnapshot(),
      };
    }
    if (
      this.policy.getSettings().readOnly &&
      (params.op === "exec" ||
        params.op === "new" ||
        params.op === "kill" ||
        params.op === "rename")
    ) {
      return {
        ok: false,
        message: "当前处于只读模式，请先关闭只读开关再执行写操作",
        snapshot: this.getCachedSnapshot(),
      };
    }

    const ready = await this.ensureCliReady();
    if (!ready.ok) {
      return {
        ok: false,
        message: ready.error,
        snapshot: this.getCachedSnapshot(),
      };
    }

    const deviceId = validateDeviceId(params.deviceId);
    const dev = this.getDeviceMeta(deviceId);
    const deviceName = dev?.deviceName || deviceId;
    const platform = dev?.platform || "Windows";
    const shell = validateShell(
      params.shell,
      normalizeShellForDevice(undefined, platform),
    );
    const sessionName = validateSessionName(
      params.session || defaultManagedSessionName(shell),
    );

    if (params.op === "exec") {
      const command = params.command ?? "";
      if (!command.trim()) {
        return {
          ok: false,
          message: "命令不能为空",
          snapshot: this.getCachedSnapshot(),
        };
      }
      const mode: UuExecMode = shell === "cmd" ? "isolated" : "persistent";
      const job = this.jobs.createJob({
        deviceId,
        deviceName,
        session: sessionName,
        shell,
        mode,
        command,
        status: "queued",
      });
      this.dispatchJobExecution({
        source: "app",
        cliPath: ready.cliPath,
        job,
        command,
        mode,
        timeoutSec: 600,
        maxBytes: 32768,
        decisionTag: "allowed",
      });
      const after = await this.jobs.waitForJob(job.id, DEFAULT_EXEC_WAIT_MS);
      const cur = after ?? job;
      const formatted = this.jobs.getFormattedOutput(cur.id, 4096);
      return {
        ok: isTerminalJobStatus(cur.status) ? cur.status === "completed" && cur.exitCode === 0 : true,
        message: isTerminalJobStatus(cur.status)
          ? cur.error || `执行完成 (exit=${cur.exitCode ?? 0})`
          : `已转后台运行 (${cur.id})`,
        jobId: cur.id,
        status: cur.status,
        exitCode: cur.exitCode,
        output: formatted.text,
        snapshot: this.getCachedSnapshot(),
      };
    }

    const res = await this.executeNonExecCoreAction(
      "app",
      ready.cliPath,
      {
        deviceId,
        action: params.op,
        session: sessionName,
        shell,
        newName: params.newName,
      },
      deviceName,
      "allowed",
    );

    return {
      ok: res.ok,
      message: res.ok ? res.output || "操作完成" : res.error || "操作失败",
      snapshot: this.getCachedSnapshot(),
    };
  }

  handleAppSettings(patch: {
    enabled?: boolean;
    readOnly?: boolean;
    allowlist?: string[];
    confirmMode?: UuConfirmMode;
    skipConfirmForAllowlist?: boolean;
    denyPatterns?: string[];
    defaultDevice?: string | null;
    aliases?: Record<string, string>;
  }): UuSnapshot {
    this.policy.updateSettings(patch);
    return this.getCachedSnapshot();
  }

  shutdown(): void {
    this.pool.shutdown();
  }
}
