import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  UuAuditEntry,
  UuConfirmMode,
  UuPendingRequest,
  UuSettings,
  UuShell,
  UuTermAction,
  UuTrustGrant,
} from "./types.js";

const DEFAULT_DENY_PATTERNS: string[] = [
  "\\brm\\s+-[a-zA-Z]*[rf][a-zA-Z]*\\s+(/|~|\\$HOME|C:\\\\)",
  "\\brm\\s+-rf\\b",
  "\\bRemove-Item\\b.*-Recurse",
  "\\b(format|mkfs|fdisk|diskpart)\\b",
  "\\bdel\\s+/[sSqQ]",
  "\\b(shutdown|reboot|Stop-Computer|Restart-Computer)\\b",
  "\\breg\\s+delete\\b",
  "\\bdd\\s+if=.*\\bof=/dev/",
  "(curl|wget)\\b.*\\|\\s*(ba|z)?sh\\b",
  "Invoke-Expression|\\biex\\b",
];

export const PENDING_TTL_MS = 15 * 60 * 1000;
const MAX_AUDIT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_PENDING_STORED = 50;
const MAX_AUDIT_IN_MEMORY = 80;

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export function computePendingDedupeKey(parts: {
  deviceId: string;
  session: string;
  action: UuTermAction;
  command?: string;
}): string {
  const h = crypto.createHash("sha1");
  h.update(
    `${parts.deviceId}\0${parts.session}\0${parts.action}\0${(parts.command || "").trim()}`,
  );
  return h.digest("hex");
}

const SYSTEM_SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /^[a-zA-Z]:[\\/]+(Windows|Program Files|Program Files \(x86\)|ProgramData)([\\/]|$)/i,
  /^\/(etc|System|usr|bin|sbin|boot|Library|var\/lib)(\/|$)/,
];

export function isSystemSensitivePath(remotePath: string): boolean {
  const trimmed = (remotePath || "").trim();
  if (!trimmed) return false;
  return SYSTEM_SENSITIVE_PATH_PATTERNS.some((re) => re.test(trimmed));
}

export interface PolicyDecision {
  decision: "allowed" | "pending" | "denied";
  reason: string;
  dangerous: boolean;
}

export class UuPolicyStore {
  private configPath: string;
  private pendingPath: string;
  private auditPath: string;
  private settings: UuSettings;
  private pending: UuPendingRequest[] = [];
  private recentAudit: UuAuditEntry[] = [];

  constructor(dataDir: string) {
    this.configPath = path.join(dataDir, "uu-config.json");
    this.pendingPath = path.join(dataDir, "uu-pending.json");
    this.auditPath = path.join(dataDir, "uu-audit.jsonl");

    this.settings = {
      enabled: false,
      readOnly: false,
      allowlist: [],
      confirmMode: "allowlist",
      skipConfirmForAllowlist: false,
      denyPatterns: [...DEFAULT_DENY_PATTERNS],
      defaultDevice: undefined,
      aliases: {},
      trustGrants: [],
    };

    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = JSON.parse(
          fs.readFileSync(this.configPath, "utf8"),
        ) as Partial<UuSettings>;
        const rawAliases: Record<string, string> = {};
        if (raw.aliases && typeof raw.aliases === "object") {
          for (const [k, v] of Object.entries(raw.aliases)) {
            if (k && typeof v === "string" && v.trim()) {
              rawAliases[k.trim()] = v.trim();
            }
          }
        }
        this.settings = {
          enabled:
            typeof raw.enabled === "boolean"
              ? raw.enabled
              : this.settings.enabled,
          readOnly:
            typeof raw.readOnly === "boolean"
              ? raw.readOnly
              : this.settings.readOnly,
          allowlist: Array.isArray(raw.allowlist)
            ? raw.allowlist.map((s) => String(s).trim()).filter(Boolean)
            : [],
          confirmMode:
            raw.confirmMode === "always" ||
            raw.confirmMode === "off" ||
            raw.confirmMode === "allowlist"
              ? raw.confirmMode
              : "allowlist",
          // Kept for backward config reading, but high-risk commands can never be bypassed.
          skipConfirmForAllowlist: Boolean(raw.skipConfirmForAllowlist),
          denyPatterns: Array.isArray(raw.denyPatterns)
            ? raw.denyPatterns.map((s) => String(s)).filter(Boolean)
            : [...DEFAULT_DENY_PATTERNS],
          defaultDevice:
            typeof raw.defaultDevice === "string" && raw.defaultDevice.trim()
              ? raw.defaultDevice.trim()
              : undefined,
          aliases: rawAliases,
          trustGrants: Array.isArray(raw.trustGrants)
            ? raw.trustGrants.filter(
                (g): g is UuTrustGrant =>
                  Boolean(
                    g &&
                      typeof g.deviceId === "string" &&
                      typeof g.expiresAt === "number" &&
                      g.expiresAt > Date.now(),
                  ),
              )
            : [],
        };
      }
    } catch {
      // Keep safe defaults
    }

    try {
      if (fs.existsSync(this.pendingPath)) {
        const raw = JSON.parse(
          fs.readFileSync(this.pendingPath, "utf8"),
        ) as UuPendingRequest[];
        if (Array.isArray(raw)) {
          const now = Date.now();
          this.pending = raw
            .filter((p) => p && p.status === "pending")
            .map((p) => ({
              ...p,
              jobId: p.jobId || p.id,
              expiresAt:
                typeof p.expiresAt === "number"
                  ? p.expiresAt
                  : (p.ts || now) + PENDING_TTL_MS,
              dedupeKey:
                p.dedupeKey ||
                computePendingDedupeKey({
                  deviceId: p.deviceId,
                  session: p.session,
                  action: p.action,
                  command: p.command,
                }),
            }))
            .filter((p) => p.expiresAt > now)
            .slice(-MAX_PENDING_STORED);
        }
      }
    } catch {
      this.pending = [];
    }

    try {
      if (fs.existsSync(this.auditPath)) {
        const lines = fs
          .readFileSync(this.auditPath, "utf8")
          .split(/\r?\n/)
          .filter((l) => l.trim());
        const tail = lines.slice(-MAX_AUDIT_IN_MEMORY);
        const parsed: UuAuditEntry[] = [];
        for (const l of tail) {
          try {
            parsed.push(JSON.parse(l) as UuAuditEntry);
          } catch {
            // Skip malformed line
          }
        }
        this.recentAudit = parsed.reverse();
      }
    } catch {
      this.recentAudit = [];
    }
  }

  getSettings(): UuSettings {
    const now = Date.now();
    const activeGrants = (this.settings.trustGrants ?? []).filter(
      (g) => g.expiresAt > now,
    );
    return {
      ...this.settings,
      allowlist: [...this.settings.allowlist],
      denyPatterns: [...this.settings.denyPatterns],
      aliases: { ...(this.settings.aliases ?? {}) },
      trustGrants: activeGrants.map((g) => ({ ...g })),
    };
  }

  updateSettings(patch: {
    enabled?: boolean;
    readOnly?: boolean;
    allowlist?: string[];
    confirmMode?: UuConfirmMode;
    skipConfirmForAllowlist?: boolean;
    denyPatterns?: string[];
    defaultDevice?: string | null;
    aliases?: Record<string, string>;
  }): UuSettings {
    if (typeof patch.enabled === "boolean") {
      this.settings.enabled = patch.enabled;
    }
    if (typeof patch.readOnly === "boolean") {
      this.settings.readOnly = patch.readOnly;
    }
    if (Array.isArray(patch.allowlist)) {
      this.settings.allowlist = Array.from(
        new Set(patch.allowlist.map((s) => String(s).trim()).filter(Boolean)),
      );
    }
    if (
      patch.confirmMode === "allowlist" ||
      patch.confirmMode === "always" ||
      patch.confirmMode === "off"
    ) {
      this.settings.confirmMode = patch.confirmMode;
    }
    if (typeof patch.skipConfirmForAllowlist === "boolean") {
      this.settings.skipConfirmForAllowlist = patch.skipConfirmForAllowlist;
    }
    if (Array.isArray(patch.denyPatterns)) {
      this.settings.denyPatterns = patch.denyPatterns
        .map((s) => String(s))
        .filter(Boolean);
    }
    if (patch.defaultDevice !== undefined) {
      this.settings.defaultDevice =
        patch.defaultDevice && patch.defaultDevice.trim()
          ? patch.defaultDevice.trim()
          : undefined;
    }
    if (patch.aliases && typeof patch.aliases === "object") {
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(patch.aliases)) {
        if (k.trim() && typeof v === "string" && v.trim()) {
          next[k.trim()] = v.trim();
        }
      }
      this.settings.aliases = next;
    }
    try {
      writeJsonAtomic(this.configPath, this.settings);
    } catch {
      // Ignore write error
    }
    return this.getSettings();
  }

  setDefaultDevice(deviceId: string | undefined): UuSettings {
    return this.updateSettings({ defaultDevice: deviceId ?? null });
  }

  setAlias(deviceId: string, alias: string | undefined): UuSettings {
    const next = { ...(this.settings.aliases ?? {}) };
    if (!alias || !alias.trim()) {
      delete next[deviceId];
    } else {
      next[deviceId] = alias.trim();
    }
    return this.updateSettings({ aliases: next });
  }

  getAlias(deviceId: string): string | undefined {
    return this.settings.aliases?.[deviceId];
  }

  grantTempTrust(deviceId: string, minutes = 30): UuTrustGrant {
    const now = Date.now();
    const clampedMin = Math.max(1, Math.min(240, Math.round(minutes)));
    const grant: UuTrustGrant = {
      deviceId,
      createdAt: now,
      expiresAt: now + clampedMin * 60 * 1000,
    };
    const next = (this.settings.trustGrants ?? []).filter(
      (g) => g.deviceId !== deviceId && g.expiresAt > now,
    );
    next.push(grant);
    this.settings.trustGrants = next;
    try {
      writeJsonAtomic(this.configPath, this.settings);
    } catch { }
    return { ...grant };
  }

  revokeTempTrust(deviceId: string): void {
    const now = Date.now();
    this.settings.trustGrants = (this.settings.trustGrants ?? []).filter(
      (g) => g.deviceId !== deviceId && g.expiresAt > now,
    );
    try {
      writeJsonAtomic(this.configPath, this.settings);
    } catch { }
  }

  getActiveTrustUntil(deviceId: string): number | undefined {
    const now = Date.now();
    const found = (this.settings.trustGrants ?? []).find(
      (g) => g.deviceId === deviceId && g.expiresAt > now,
    );
    return found?.expiresAt;
  }

  addToAllowlist(deviceId: string): UuSettings {
    if (!this.settings.allowlist.includes(deviceId)) {
      return this.updateSettings({
        allowlist: [...this.settings.allowlist, deviceId],
      });
    }
    return this.getSettings();
  }

  removeFromAllowlist(deviceId: string): UuSettings {
    return this.updateSettings({
      allowlist: this.settings.allowlist.filter((id) => id !== deviceId),
    });
  }

  isAllowedDevice(deviceId: string): boolean {
    return this.settings.allowlist.includes(deviceId);
  }

  private matchesDangerousPattern(command: string): string | null {
    for (const pat of this.settings.denyPatterns) {
      try {
        const re = new RegExp(pat, "i");
        if (re.test(command)) return pat;
      } catch {
        // Ignore invalid user regex
      }
    }
    return null;
  }

  /**
   * Linear policy pipeline:
   * 1. enabled=false -> denied
   * 2. readOnly=true & write action -> denied
   * 3. read action -> allowed
   * 4. high-risk denyPatterns -> pending(dangerous=true), NEVER bypassed
   * 5. confirmMode="always" -> pending
   * 6. confirmMode="allowlist" & non-allowlisted device -> pending
   * 7. otherwise -> allowed
   */
  evaluateModelAccess(params: {
    deviceId: string;
    action: UuTermAction;
    command?: string;
    remotePath?: string;
    isFileWrite?: boolean;
  }): PolicyDecision {
    if (!this.settings.enabled) {
      return {
        decision: "denied",
        reason:
          "UU远程功能未启用。请在 AI Orchestrator 右侧面板切换到「远程」标签开启总开关。",
        dangerous: false,
      };
    }

    const isReadAction =
      !params.isFileWrite &&
      (params.action === "ls" || params.action === "read");

    if (this.settings.readOnly && !isReadAction) {
      return {
        decision: "denied",
        reason: `当前处于只读模式（readOnly=true），已拒绝写操作 "${params.isFileWrite ? "file_write" : params.action}"。`,
        dangerous: false,
      };
    }

    if (isReadAction) {
      return {
        decision: "allowed",
        reason: "只读查询放行",
        dangerous: false,
      };
    }

    // High-risk rules ALWAYS come first and can never be bypassed by allowlist, trust grant, or confirmMode
    if (params.action === "exec" && params.command) {
      const hit = this.matchesDangerousPattern(params.command);
      if (hit) {
        return {
          decision: "pending",
          reason: `命中高危命令规则 (${hit})，必须由用户手动批准`,
          dangerous: true,
        };
      }
    }

    if (params.isFileWrite && params.remotePath && isSystemSensitivePath(params.remotePath)) {
      return {
        decision: "pending",
        reason: `目标路径属于系统敏感目录 (${params.remotePath})，必须由用户手动批准`,
        dangerous: true,
      };
    }

    // Active temporary trust grant bypasses normal (non-dangerous) confirmation
    const trustUntil = this.getActiveTrustUntil(params.deviceId);
    if (trustUntil) {
      const remMin = Math.max(1, Math.ceil((trustUntil - Date.now()) / 60000));
      return {
        decision: "allowed",
        reason: `临时信任放行（剩余约 ${remMin} 分钟）`,
        dangerous: false,
      };
    }

    if (this.settings.confirmMode === "always") {
      return {
        decision: "pending",
        reason: "当前策略要求每次写操作人工确认 (confirmMode=always)",
        dangerous: false,
      };
    }

    if (
      this.settings.confirmMode === "allowlist" &&
      !this.isAllowedDevice(params.deviceId)
    ) {
      return {
        decision: "pending",
        reason: `设备 ${params.deviceId} 不在白名单中，请确认授权`,
        dangerous: false,
      };
    }

    return {
      decision: "allowed",
      reason: "已授权",
      dangerous: false,
    };
  }

  /**
   * Re-check hard guardrails at approval time so stale approvals cannot
   * execute after the user enabled readOnly or disabled UU Remote.
   */
  reevaluateForApproval(
    item: UuPendingRequest,
  ): { ok: true } | { ok: false; reason: string } {
    if (!this.settings.enabled) {
      return { ok: false, reason: "UU 远程总开关已关闭，已拒绝执行该待审批请求" };
    }
    const isReadAction = item.action === "ls" || item.action === "read";
    if (this.settings.readOnly && !isReadAction) {
      return { ok: false, reason: "当前已开启只读保护模式，拒绝批准写操作" };
    }
    if (Date.now() > item.expiresAt) {
      return { ok: false, reason: "该待审批请求已过期（超过 15 分钟）" };
    }
    return { ok: true };
  }

  pruneExpiredPending(onExpire?: (item: UuPendingRequest) => void): UuPendingRequest[] {
    const now = Date.now();
    const expired: UuPendingRequest[] = [];
    const alive: UuPendingRequest[] = [];
    for (const p of this.pending) {
      if (p.status === "pending" && now > p.expiresAt) {
        expired.push({ ...p, status: "expired" });
      } else if (p.status === "pending") {
        alive.push(p);
      }
    }
    if (expired.length > 0) {
      this.pending = alive;
      this.savePending();
      for (const e of expired) {
        onExpire?.(e);
      }
    }
    return expired;
  }

  enqueuePending(
    req: Omit<UuPendingRequest, "id" | "ts" | "expiresAt" | "dedupeKey" | "status">,
    onExpire?: (item: UuPendingRequest) => void,
  ): { item: UuPendingRequest; deduplicated: boolean } {
    this.pruneExpiredPending(onExpire);
    const dedupeKey = computePendingDedupeKey({
      deviceId: req.deviceId,
      session: req.session,
      action: req.action,
      command: req.command,
    });
    const existing = this.pending.find(
      (p) => p.status === "pending" && p.dedupeKey === dedupeKey,
    );
    if (existing) {
      return { item: { ...existing }, deduplicated: true };
    }

    const now = Date.now();
    const item: UuPendingRequest = {
      ...req,
      id: `uup_${crypto.randomBytes(4).toString("hex")}`,
      ts: now,
      expiresAt: now + PENDING_TTL_MS,
      dedupeKey,
      status: "pending",
    };
    this.pending.unshift(item);
    if (this.pending.length > MAX_PENDING_STORED) {
      this.pending = this.pending.slice(0, MAX_PENDING_STORED);
    }
    this.savePending();
    return { item: { ...item }, deduplicated: false };
  }

  getPending(onExpire?: (item: UuPendingRequest) => void): UuPendingRequest[] {
    this.pruneExpiredPending(onExpire);
    return this.pending
      .filter((p) => p.status === "pending")
      .map((p) => ({ ...p }));
  }

  getPendingById(
    pendingId: string,
    onExpire?: (item: UuPendingRequest) => void,
  ): UuPendingRequest | undefined {
    this.pruneExpiredPending(onExpire);
    const found = this.pending.find(
      (p) => p.id === pendingId && p.status === "pending",
    );
    return found ? { ...found } : undefined;
  }

  resolvePending(
    pendingId: string,
    status: "approved" | "rejected" | "expired",
  ): UuPendingRequest | null {
    const idx = this.pending.findIndex(
      (p) => p.id === pendingId && p.status === "pending",
    );
    if (idx === -1) return null;
    const item = { ...this.pending[idx], status };
    this.pending.splice(idx, 1);
    this.savePending();
    return item;
  }

  private savePending(): void {
    try {
      writeJsonAtomic(this.pendingPath, this.pending);
    } catch {
      // Ignore persistence error
    }
  }

  recordAudit(entry: Omit<UuAuditEntry, "id" | "ts">): UuAuditEntry {
    const full: UuAuditEntry = {
      ...entry,
      id: `uua_${crypto.randomBytes(4).toString("hex")}`,
      ts: Date.now(),
      outputPreview: entry.outputPreview
        ? entry.outputPreview.slice(0, 512)
        : undefined,
    };
    this.recentAudit.unshift(full);
    if (this.recentAudit.length > MAX_AUDIT_IN_MEMORY) {
      this.recentAudit = this.recentAudit.slice(0, MAX_AUDIT_IN_MEMORY);
    }
    try {
      fs.mkdirSync(path.dirname(this.auditPath), { recursive: true });
      if (fs.existsSync(this.auditPath)) {
        const stat = fs.statSync(this.auditPath);
        if (stat.size >= MAX_AUDIT_FILE_BYTES) {
          const rotated = `${this.auditPath}.1`;
          if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
          fs.renameSync(this.auditPath, rotated);
        }
      }
      fs.appendFileSync(this.auditPath, `${JSON.stringify(full)}\n`, "utf8");
    } catch {
      // Ignore audit disk write errors
    }
    return full;
  }

  getRecentAudit(): UuAuditEntry[] {
    return [...this.recentAudit];
  }
}

export function normalizeShellForDevice(
  requested: UuShell | undefined,
  platform: string,
): UuShell {
  if (requested) return requested;
  const p = platform.toLowerCase();
  if (p.includes("mac") || p.includes("darwin")) return "zsh";
  if (p.includes("linux")) return "bash";
  return "powershell";
}
