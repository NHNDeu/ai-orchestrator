import crypto from "node:crypto";
import {
  hasUuSession,
  killUuSession,
  renameUuSession,
  validateDeviceId,
  validateSessionName,
} from "./cli.js";
import { headTailTruncate, StreamingFrameParser } from "./frame.js";
import { stripAnsi } from "./protocol.js";
import { spawnUuPty, type PtyTransport } from "./pty.js";
import { buildReadyProbe, buildWrappedCommandLines } from "./shell.js";
import type { UuExecMode, UuExecResult, UuShell } from "./types.js";

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const RING_MAX_CHARS = 32768;
const HANDSHAKE_TIMEOUT_MS = 18000;
const CANCEL_RECOVERY_MS = 2500;

export interface StreamingExecParams {
  cliPath: string;
  deviceId: string;
  sessionName: string;
  shell: UuShell;
  command: string;
  mode?: UuExecMode;
  cwd?: string;
  env?: Record<string, string>;
  hardTimeoutSec?: number;
  maxBytes?: number;
  reqId?: string;
  abortSignal?: AbortSignal;
  onStarted?: (info: { sessionRecreated: boolean }) => void;
  onOutputChunk?: (chunk: string) => void;
}

interface QueuedExec {
  command: string;
  mode: UuExecMode;
  cwd?: string;
  env?: Record<string, string>;
  hardTimeoutSec: number;
  maxBytes: number;
  reqId: string;
  abortSignal?: AbortSignal;
  onStarted?: (info: { sessionRecreated: boolean }) => void;
  onOutputChunk?: (chunk: string) => void;
  resolve: (res: UuExecResult) => void;
}

interface ManagedSession {
  key: string;
  deviceId: string;
  sessionName: string;
  shell: UuShell;
  generation: number;
  state: "opening" | "ready" | "running" | "closed";
  transport: PtyTransport;
  ringBuf: string;
  queue: QueuedExec[];
  active: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
  wasRecreated: boolean;
  onCleanedData?: (cleaned: string) => void;
  onUnexpectedExit?: (reason: string) => void;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class UuSessionPool {
  private sessions = new Map<string, ManagedSession>();
  private openingPromises = new Map<string, Promise<ManagedSession>>();
  private previouslyClosedKeys = new Set<string>();
  private shuttingDown = false;
  private nextGen = 1;

  private makeKey(deviceId: string, sessionName: string): string {
    return `${deviceId}:${sessionName}`;
  }

  private appendRing(entry: ManagedSession, chunk: string): void {
    entry.ringBuf += chunk;
    if (entry.ringBuf.length > RING_MAX_CHARS) {
      entry.ringBuf = entry.ringBuf.slice(-RING_MAX_CHARS);
    }
  }

  private resetIdleTimer(entry: ManagedSession): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.state === "closed" || entry.active || entry.queue.length > 0) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      if (!entry.active && entry.queue.length === 0) {
        this.closeLocalEntry(entry, false);
      }
    }, IDLE_TIMEOUT_MS);
    entry.idleTimer.unref?.();
  }

  private isEntryClosed(entry: ManagedSession): boolean {
    return entry.state === "closed";
  }

  private closeLocalEntry(entry: ManagedSession, markRecreated = true): void {
    if (entry.state === "closed") return;
    entry.state = "closed";
    if (markRecreated) {
      this.previouslyClosedKeys.add(entry.key);
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.sessions.get(entry.key)?.generation === entry.generation) {
      this.sessions.delete(entry.key);
    }
    try {
      entry.transport.close();
    } catch { }
  }

  private async openSession(
    cliPath: string,
    deviceId: string,
    sessionName: string,
    shell: UuShell,
  ): Promise<ManagedSession> {
    const key = this.makeKey(deviceId, sessionName);
    const existing = this.sessions.get(key);
    if (existing && existing.state !== "closed") {
      return existing;
    }

    const inflight = this.openingPromises.get(key);
    if (inflight) return inflight;

    const promise = (async (): Promise<ManagedSession> => {
      if (this.shuttingDown) {
        throw new Error("UU session pool is shutting down");
      }

      let hasState = await hasUuSession(cliPath, deviceId, sessionName);
      if (hasState === "unknown") {
        await delayMs(500);
        hasState = await hasUuSession(cliPath, deviceId, sessionName);
      }
      if (hasState === "unknown") {
        throw new Error(
          `无法确认远端会话 "${sessionName}" 状态（设备可能离线或通道超时），已拒绝新建重复会话。`,
        );
      }

      const args =
        hasState === "exists"
          ? ["term", "-d", deviceId, "attach", sessionName]
          : ["term", "-d", deviceId, "new", sessionName, "--shell", shell];

      const transport = spawnUuPty(cliPath, args, { cols: 160, rows: 40 });
      const gen = this.nextGen++;
      const wasRecreated = this.previouslyClosedKeys.delete(key);
      const entry: ManagedSession = {
        key,
        deviceId,
        sessionName,
        shell,
        generation: gen,
        state: "opening",
        transport,
        ringBuf: "",
        queue: [],
        active: false,
        idleTimer: null,
        lastUsedAt: Date.now(),
        wasRecreated,
      };

      const unsubData = transport.onData((chunk) => {
        const cleaned = stripAnsi(chunk);
        this.appendRing(entry, cleaned);
        entry.onCleanedData?.(cleaned);
      });

      const unsubExit = transport.onExit((code) => {
        const wasOpen = entry.state !== "closed";
        unsubData();
        unsubExit();
        this.closeLocalEntry(entry, true);
        if (wasOpen) {
          entry.onUnexpectedExit?.(`PTY exited unexpectedly (code=${code ?? "null"})`);
        }
      });

      this.sessions.set(key, entry);

      // Handshake: backed-off readiness probe until matched or timed out
      const probeId = crypto.randomBytes(4).toString("hex");
      const readyMarker = `__UU_READY_${probeId}__`;
      const probeCmd = buildReadyProbe(shell, probeId);

      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let probeBuf = "";
          const timers: Array<ReturnType<typeof setTimeout>> = [];

          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            for (const t of timers) clearTimeout(t);
            entry.onCleanedData = undefined;
            entry.onUnexpectedExit = undefined;
            if (err) reject(err);
            else resolve();
          };

          entry.onUnexpectedExit = (reason) => {
            finish(new Error(`Failed to open remote terminal "${sessionName}": ${reason}`));
          };

          entry.onCleanedData = (cleaned) => {
            probeBuf += cleaned;
            if (probeBuf.includes(readyMarker)) {
              finish();
              return;
            }
            if (probeBuf.length > 4096) {
              probeBuf = probeBuf.slice(-1024);
            }
          };

          const sendProbe = () => {
            if (settled || entry.state === "closed") return;
            transport.write(probeCmd);
          };

          // Backed-off probes: 300ms, 1800ms, 4800ms, 9300ms, 14000ms
          for (const wait of [300, 1800, 4800, 9300, 14000]) {
            timers.push(setTimeout(sendProbe, wait));
          }
          timers.push(
            setTimeout(() => {
              const tail = entry.ringBuf.slice(-400).trim();
              finish(
                new Error(
                  `Remote terminal handshake timed out (${HANDSHAKE_TIMEOUT_MS}ms).${tail ? ` Output tail: ${tail}` : ""}`,
                ),
              );
            }, HANDSHAKE_TIMEOUT_MS),
          );
        });
      } catch (err) {
        this.closeLocalEntry(entry, true);
        throw err;
      }

      entry.state = "ready";
      entry.lastUsedAt = Date.now();
      this.resetIdleTimer(entry);
      return entry;
    })();

    this.openingPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      this.openingPromises.delete(key);
    }
  }

  async ensureSession(
    cliPath: string,
    deviceId: string,
    sessionName: string,
    shell: UuShell,
  ): Promise<{ ok: boolean; sessionName: string; shell: UuShell; error?: string }> {
    const id = validateDeviceId(deviceId);
    const name = validateSessionName(sessionName);
    try {
      const entry = await this.openSession(cliPath, id, name, shell);
      this.resetIdleTimer(entry);
      return { ok: true, sessionName: entry.sessionName, shell: entry.shell };
    } catch (err) {
      return {
        ok: false,
        sessionName: name,
        shell,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async execStreaming(params: StreamingExecParams): Promise<UuExecResult> {
    const id = validateDeviceId(params.deviceId);
    const name = validateSessionName(params.sessionName);
    if (this.shuttingDown) {
      return {
        ok: false,
        status: "error",
        exitCode: null,
        output: "",
        truncated: false,
        error: "UU session pool is shutting down",
      };
    }

    let entry: ManagedSession;
    try {
      entry = await this.openSession(params.cliPath, id, name, params.shell);
    } catch (err) {
      return {
        ok: false,
        status: "disconnected",
        exitCode: null,
        output: "",
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const mode: UuExecMode =
      entry.shell === "cmd" ? "isolated" : (params.mode ?? "persistent");
    const reqId = params.reqId || crypto.randomBytes(5).toString("hex");
    const hardTimeoutSec = Math.max(3, Math.min(3600, params.hardTimeoutSec ?? 600));
    const maxBytes = Math.max(512, Math.min(262144, params.maxBytes ?? 32768));

    return new Promise<UuExecResult>((resolve) => {
      entry.queue.push({
        command: params.command,
        mode,
        cwd: params.cwd,
        env: params.env,
        hardTimeoutSec,
        maxBytes,
        reqId,
        abortSignal: params.abortSignal,
        onStarted: params.onStarted,
        onOutputChunk: params.onOutputChunk,
        resolve,
      });
      void this.drainQueue(entry, params.cliPath);
    });
  }

  async exec(
    cliPath: string,
    deviceId: string,
    sessionName: string,
    shell: UuShell,
    command: string,
    timeoutSec = 60,
    maxBytes = 32768,
  ): Promise<UuExecResult> {
    return this.execStreaming({
      cliPath,
      deviceId,
      sessionName,
      shell,
      command,
      mode: shell === "cmd" ? "isolated" : "persistent",
      hardTimeoutSec: timeoutSec,
      maxBytes,
    });
  }

  private async drainQueue(entry: ManagedSession, cliPath: string): Promise<void> {
    if (entry.active || entry.state === "closed") return;
    const item = entry.queue.shift();
    if (!item) {
      this.resetIdleTimer(entry);
      return;
    }

    if (item.abortSignal?.aborted) {
      item.resolve({
        ok: false,
        status: "cancelled",
        exitCode: null,
        output: "",
        truncated: false,
        error: "作业在排队期间已取消",
      });
      void this.drainQueue(entry, cliPath);
      return;
    }

    entry.active = true;
    entry.state = "running";
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    const sessionRecreated = entry.wasRecreated;
    entry.wasRecreated = false;
    item.onStarted?.({ sessionRecreated });

    const res = await this.runSingleExec(entry, item, sessionRecreated);
    entry.active = false;
    entry.lastUsedAt = Date.now();
    if (!this.isEntryClosed(entry)) {
      entry.state = "ready";
    }
    item.resolve(res);

    if (this.isEntryClosed(entry)) {
      const remaining = entry.queue.splice(0, entry.queue.length);
      if (remaining.length > 0 && !this.shuttingDown) {
        // Re-enqueue remaining jobs transparently on a reopened session
        for (const rest of remaining) {
          void this.execStreaming({
            cliPath,
            deviceId: entry.deviceId,
            sessionName: entry.sessionName,
            shell: entry.shell,
            command: rest.command,
            mode: rest.mode,
            cwd: rest.cwd,
            env: rest.env,
            hardTimeoutSec: rest.hardTimeoutSec,
            maxBytes: rest.maxBytes,
            reqId: rest.reqId,
            abortSignal: rest.abortSignal,
            onStarted: rest.onStarted,
            onOutputChunk: rest.onOutputChunk,
          }).then(rest.resolve);
        }
      } else {
        for (const rest of remaining) {
          rest.resolve({
            ok: false,
            status: "disconnected",
            exitCode: null,
            output: "",
            truncated: false,
            error: "Session closed while pool is shutting down",
          });
        }
      }
      return;
    }

    void this.drainQueue(entry, cliPath);
  }

  private runSingleExec(
    entry: ManagedSession,
    item: QueuedExec,
    sessionRecreated: boolean,
  ): Promise<UuExecResult> {
    const writes = buildWrappedCommandLines({
      shell: entry.shell,
      command: item.command,
      reqId: item.reqId,
      mode: item.mode,
      cwd: item.cwd,
      env: item.env,
    });
    const timeoutMs = item.hardTimeoutSec * 1000;

    return new Promise<UuExecResult>((resolve) => {
      let finished = false;
      let interrupting: "timeout" | "cancelled" | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
      let probeTimer: ReturnType<typeof setTimeout> | null = null;
      let recoveryProbeMarker = "";
      let recoveryBuf = "";
      let collected = "";
      let collectedBytes = 0;
      const collectCap = Math.max(item.maxBytes * 2, 65536);

      const appendCollected = (chunk: string) => {
        if (!chunk) return;
        item.onOutputChunk?.(chunk);
        if (collectedBytes < collectCap) {
          collected += chunk;
          collectedBytes += Buffer.byteLength(chunk, "utf8");
        }
      };

      const parser = new StreamingFrameParser(item.reqId, appendCollected);

      const onAbort = () => {
        beginInterrupt("cancelled");
      };

      const done = (result: UuExecResult) => {
        if (finished) return;
        finished = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (recoveryTimer) clearTimeout(recoveryTimer);
        if (probeTimer) clearTimeout(probeTimer);
        if (item.abortSignal) {
          item.abortSignal.removeEventListener("abort", onAbort);
        }
        entry.onCleanedData = undefined;
        entry.onUnexpectedExit = undefined;
        resolve(result);
      };

      const beginInterrupt = (kind: "timeout" | "cancelled") => {
        if (finished || interrupting) return;
        interrupting = kind;
        parser.flushPartial();
        entry.transport.sendCtrlC();

        // After 500ms send a quick readiness probe to verify the shell is still responsive
        const probeId = crypto.randomBytes(3).toString("hex");
        recoveryProbeMarker = `__UU_READY_${probeId}__`;
        const probeCmd = buildReadyProbe(entry.shell, probeId);
        probeTimer = setTimeout(() => {
          if (finished || entry.state === "closed") return;
          entry.transport.write(probeCmd);
        }, 500);

        recoveryTimer = setTimeout(() => {
          // Shell did not recover after Ctrl+C -> escalate by closing only this local session
          this.closeLocalEntry(entry, true);
          const { text, truncated } = headTailTruncate(collected, item.maxBytes);
          done({
            ok: false,
            status: kind,
            exitCode: null,
            output: text,
            truncated,
            sessionRecreated,
            remoteMayStillBeRunning: true,
            error:
              kind === "cancelled"
                ? "已发送 Ctrl+C 取消作业，但远端进程未响应，已重置本地会话挂载"
                : `命令超过硬超时 ${item.hardTimeoutSec}s（已发送 Ctrl+C，远端未响应，已重置本地会话挂载）`,
          });
        }, CANCEL_RECOVERY_MS);
      };

      entry.onUnexpectedExit = (reason) => {
        parser.flushPartial();
        const { text, truncated } = headTailTruncate(
          collected || entry.ringBuf.slice(-2000),
          item.maxBytes,
        );
        done({
          ok: false,
          status: "disconnected",
          exitCode: null,
          output: text,
          truncated,
          sessionRecreated,
          remoteMayStillBeRunning: true,
          error: reason,
        });
      };

      entry.onCleanedData = (cleaned) => {
        if (finished) return;
        const reachedDone = parser.feed(cleaned);
        if (reachedDone) {
          const res = parser.getResult();
          const { text, truncated } = headTailTruncate(collected, item.maxBytes);
          if (interrupting) {
            done({
              ok: false,
              status: interrupting,
              exitCode: res.exitCode,
              output: text,
              truncated,
              cwd: res.cwd,
              sessionRecreated,
              error:
                interrupting === "cancelled"
                  ? "作业已通过 Ctrl+C 取消（会话保持存活）"
                  : `命令超过硬超时 ${item.hardTimeoutSec}s 并已中断（会话保持存活）`,
            });
          } else {
            done({
              ok: res.exitCode === 0,
              status: "completed",
              exitCode: res.exitCode,
              output: text,
              truncated,
              cwd: res.cwd,
              sessionRecreated,
            });
          }
          return;
        }

        if (interrupting && recoveryProbeMarker) {
          recoveryBuf += cleaned;
          if (recoveryBuf.includes(recoveryProbeMarker)) {
            const { text, truncated } = headTailTruncate(collected, item.maxBytes);
            done({
              ok: false,
              status: interrupting,
              exitCode: null,
              output: text,
              truncated,
              sessionRecreated,
              error:
                interrupting === "cancelled"
                  ? "作业已取消，远端会话恢复就绪"
                  : `命令超过硬超时 ${item.hardTimeoutSec}s 并已中断，远端会话恢复就绪`,
            });
          } else if (recoveryBuf.length > 4096) {
            recoveryBuf = recoveryBuf.slice(-1024);
          }
        }
      };

      if (item.abortSignal) {
        if (item.abortSignal.aborted) {
          onAbort();
          return;
        }
        item.abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      timeoutTimer = setTimeout(() => {
        beginInterrupt("timeout");
      }, timeoutMs);

      // Write command lines sequentially (yield slightly between multi-chunk writes)
      void (async () => {
        for (let i = 0; i < writes.length; i++) {
          if (finished || entry.state === "closed") return;
          entry.transport.write(writes[i]);
          if (writes.length > 1 && i < writes.length - 1) {
            await delayMs(12);
          }
        }
      })();
    });
  }

  readRing(deviceId: string, sessionName: string, maxBytes = 16384): {
    connected: boolean;
    output: string;
    truncated: boolean;
  } {
    const key = this.makeKey(deviceId, sessionName);
    const entry = this.sessions.get(key);
    if (!entry) {
      return {
        connected: false,
        output: "",
        truncated: false,
      };
    }
    entry.lastUsedAt = Date.now();
    this.resetIdleTimer(entry);
    const buf = Buffer.from(entry.ringBuf, "utf8");
    if (buf.length <= maxBytes) {
      return { connected: true, output: entry.ringBuf, truncated: false };
    }
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    return {
      connected: true,
      output: buf.subarray(start).toString("utf8"),
      truncated: true,
    };
  }

  getActiveSessionNames(deviceId: string): string[] {
    const names: string[] = [];
    for (const entry of this.sessions.values()) {
      if (entry.deviceId === deviceId && entry.state !== "closed") {
        names.push(entry.sessionName);
      }
    }
    return names;
  }

  async killSession(
    cliPath: string,
    deviceId: string,
    sessionName: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const key = this.makeKey(deviceId, sessionName);
    const entry = this.sessions.get(key);
    if (entry) {
      this.closeLocalEntry(entry, false);
    }
    this.previouslyClosedKeys.delete(key);
    return killUuSession(cliPath, deviceId, sessionName);
  }

  async renameSession(
    cliPath: string,
    deviceId: string,
    oldName: string,
    newName: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const key = this.makeKey(deviceId, oldName);
    const entry = this.sessions.get(key);
    if (entry) {
      this.closeLocalEntry(entry, false);
    }
    return renameUuSession(cliPath, deviceId, oldName, newName);
  }

  shutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    for (const entry of Array.from(this.sessions.values())) {
      this.closeLocalEntry(entry, false);
    }
    this.sessions.clear();
  }
}
