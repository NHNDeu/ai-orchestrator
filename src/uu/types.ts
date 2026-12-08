export type UuShell = "powershell" | "cmd" | "zsh" | "bash";
export type UuExecMode = "persistent" | "isolated";
export type UuConfirmMode = "allowlist" | "always" | "off";
export type UuTermAction = "ls" | "new" | "exec" | "read" | "kill" | "rename";
export type UuFileOp = "read" | "write" | "stat" | "list" | "push" | "pull";
export type UuFileWriteMode = "overwrite" | "create" | "append";
export type UuSessionHasResult = "exists" | "absent" | "unknown";

export interface UuTrustGrant {
  deviceId: string;
  createdAt: number;
  expiresAt: number;
}
export type UuJobStatus =
  | "pending_approval"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "rejected"
  | "expired"
  | "timeout";

export type UuAuditDecision =
  | "allowed"
  | "pending"
  | "approved"
  | "rejected"
  | "denied"
  | "failed"
  | "timeout"
  | "cancelled"
  | "expired";

export interface UuDeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: string;
  isOnline: boolean;
  lastSeen: string | null;
  allowed: boolean;
  alias?: string;
  isDefault?: boolean;
  trustedUntil?: number;
}

export interface UuSessionInfo {
  name: string;
  shell?: string;
  active?: boolean;
  attached?: boolean;
  createdAt?: string | null;
  managed?: boolean;
}

export interface UuSettings {
  enabled: boolean;
  readOnly: boolean;
  allowlist: string[];
  confirmMode: UuConfirmMode;
  /** @deprecated Kept for backward config compatibility; high-risk commands can never be bypassed. */
  skipConfirmForAllowlist: boolean;
  denyPatterns: string[];
  defaultDevice?: string;
  aliases?: Record<string, string>;
  trustGrants?: UuTrustGrant[];
}

export interface UuPendingRequest {
  id: string;
  jobId: string;
  ts: number;
  expiresAt: number;
  dedupeKey: string;
  deviceId: string;
  deviceName: string;
  action: UuTermAction;
  session: string;
  shell: UuShell;
  mode?: UuExecMode;
  command?: string;
  cwd?: string;
  env?: Record<string, string>;
  newName?: string;
  timeoutSec?: number;
  maxBytes?: number;
  fileOp?: UuFileOp;
  filePath?: string;
  fileContent?: string;
  fileEncoding?: "utf8" | "base64";
  fileMode?: UuFileWriteMode;
  localPath?: string;
  reason: string;
  dangerous: boolean;
  status: "pending" | "approved" | "rejected" | "expired";
}

export interface UuJobRecord {
  id: string;
  deviceId: string;
  deviceName: string;
  session: string;
  shell: UuShell;
  mode: UuExecMode;
  command: string;
  cwd?: string;
  resultCwd?: string;
  status: UuJobStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode: number | null;
  outputBytes: number;
  outputPreview: string;
  error?: string;
  pendingId?: string;
  dangerous?: boolean;
  sessionRecreated?: boolean;
  watchId: string;
}

export interface UuAuditEntry {
  id: string;
  ts: number;
  source: "model" | "app";
  deviceId: string;
  deviceName: string;
  action: UuTermAction;
  session?: string;
  jobId?: string;
  command?: string;
  decision: UuAuditDecision;
  reason?: string;
  exitCode?: number | null;
  outputPreview?: string;
  durationMs?: number;
}

export interface UuExecResult {
  ok: boolean;
  status: "completed" | "timeout" | "cancelled" | "disconnected" | "error";
  exitCode: number | null;
  output: string;
  truncated: boolean;
  cwd?: string;
  sessionRecreated?: boolean;
  remoteMayStillBeRunning?: boolean;
  error?: string;
}

export interface UuSnapshot {
  available: boolean;
  loggedIn: boolean;
  cliPath: string | null;
  version: string | null;
  reason?: string;
  lastRefreshedAt: number;
  settings: UuSettings;
  devices: UuDeviceInfo[];
  sessionsByDevice: Record<string, UuSessionInfo[]>;
  pending: UuPendingRequest[];
  jobs: UuJobRecord[];
  audit: UuAuditEntry[];
}
