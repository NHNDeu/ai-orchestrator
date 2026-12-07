import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  applyAgyQuotaCooldown,
  emptyAgyQuota,
  isTodayLocal,
  loadClaudeConfig,
  parseAgyClaudeModels,
  parseAgyClaudeUsage,
  resolveAgyBinary,
  resolveAgyModelArg,
  resolveClaudeBinary,
  stripAgyEffortSuffix,
  type AgyClaudeEnvironmentInfo,
  type AgyClaudeProbe,
  type ClaudeBackend,
  type ClaudeCliEnvironmentInfo,
  type ClaudeEnvironmentInfo,
  type ModelInfo,
} from "./claude-helpers.js";

export type {
  AgyClaudeEnvironmentInfo,
  AgyQuotaInfo,
  ClaudeBackend,
  ClaudeCliEnvironmentInfo,
  ClaudeEnvironmentInfo,
  ModelInfo,
} from "./claude-helpers.js";

const execFileAsync = promisify(execFile);

export type TaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskEngine = "codex" | "claude";
export type RoutingStrategy =
  | "cost-smart"
  | "quality-first"
  | "codex-only"
  | "claude-only";

export type TaskMode = "read-only" | "workspace-write" | "review";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
export type StepStatus = "pending" | "active" | "done";

export interface TaskStep {
  label: string;
  status: StepStatus;
}

export interface TaskLogEntry {
  ts: number;
  kind: "info" | "reasoning" | "command" | "file" | "message" | "error";
  text: string;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export type QuotaHealth =
  | "abundant"
  | "moderate"
  | "low"
  | "exhausted"
  | "unknown";

export interface QuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  windowMinutes: number;
  resetsAt: number | null;
  resetPassed: boolean;
}

export interface CodexQuotaInfo {
  available: boolean;
  planType: string | null;
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  effectiveRemainingPct: number | null;
  health: QuotaHealth;
  canAutoUse: boolean;
  recommendedMaxConcurrency: number;
  recommendedMaxEffort: ReasoningEffort;
  hasExtraCredits: boolean;
  sampledAt: number | null;
  cooldownUntil: number | null;
  summary: string;
}

export interface CodexTask {
  id: string;
  batchId: string;
  batchTitle?: string;
  engine: TaskEngine;
  claudeBackend?: "agy" | "claude-cli";
  name: string;
  role: string;
  prompt: string;
  cwd: string;
  worktreePath?: string;
  mode: TaskMode;
  worktree: boolean;
  model: string;
  effort: ReasoningEffort;
  autoRouted?: boolean;
  routeReason?: string;
  steps: TaskStep[];
  status: TaskStatus;
  progress: number;
  phase: string;
  threadId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  retryCount: number;
  timeoutSec: number;
  costUsd?: number;
  usage: TokenUsage;
  changedFiles: string[];
  logs: TaskLogEntry[];
  finalMessage?: string;
  error?: string;
}

export interface OrchestratorSettings {
  maxConcurrency: number;
  defaultModel: string;
  defaultEffort: ReasoningEffort;
  defaultTimeoutSec: number;
  autoRetryOnRateLimit: boolean;
  autoOrchestrate: boolean;
  autoNotify: boolean;
  routingStrategy: RoutingStrategy;
  claudeBackend: ClaudeBackend;
  claudeDailyBudgetUsd: number;
  claudeMaxTaskBudgetUsd: number;
  autoFallback: boolean;
}

export interface PendingNotificationView {
  id: string;
  kind: "batch" | "resume";
  batchId?: string;
  taskIds: string[];
  title: string;
  readyAt: number;
  ageMs: number;
}

interface CompletionNotification {
  id: string;
  watchId: string;
  kind: "batch" | "resume";
  batchId?: string;
  taskIds: string[];
  title: string;
  createdAt: number;
  readyAt?: number;
  claimedAt?: number;
  attempts: number;
  lastError?: string;
  deliveredAt?: number;
  deliveredVia?: "ui" | "poll" | "manual" | "watcher";
}

export interface CodexEnvironmentInfo {
  codexPath: string | null;
  codexVersion: string | null;
  loggedIn: boolean;
  loginMessage: string;
  models: ModelInfo[];
  accessibleSlugs?: string[];
  defaultModel: string;
  defaultEffort: ReasoningEffort;
  quota: CodexQuotaInfo;
  claude: ClaudeEnvironmentInfo;
}

export interface DispatchTaskInput {
  name: string;
  prompt: string;
  engine?: "auto" | TaskEngine;
  role?: string;
  cwd?: string;
  mode?: TaskMode;
  worktree?: boolean;
  model?: string;
  effort?: "auto" | ReasoningEffort;
  preset?: "fast" | "balanced" | "deep";
  steps?: string[];
  timeoutSec?: number;
}

export interface DashboardSnapshot {
  environment: {
    codexPath: string | null;
    codexVersion: string | null;
    loggedIn: boolean;
    loginMessage: string;
    models: ModelInfo[];
    quota: CodexQuotaInfo;
    claude: ClaudeEnvironmentInfo;
  };
  settings: OrchestratorSettings;
  summary: {
    total: number;
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    overallProgress: number;
    totalInputTokens: number;
    totalCachedTokens: number;
    totalOutputTokens: number;
    totalCostUsd: number;
  };
  tasks: CodexTask[];
  pendingNotifications: PendingNotificationView[];
  deliveredNotificationIds: string[];
  serverTime: number;
}

interface PersistedState {
  settings?: Partial<OrchestratorSettings>;
  tasks?: CodexTask[];
  deliveredNotificationIds?: string[];
}

const MAX_TASKS_STORED = 50;
const MAX_LOGS_PER_TASK = 80;
const MAX_FINAL_MSG_IN_SNAPSHOT = 12000;

export function sanitizeWatchId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function parseVersionTuple(text: string): number[] {
  const m = text.match(/(\d+(?:\.\d+)+)/);
  if (!m) return [0];
  return m[1].split(".").map((n) => parseInt(n, 10) || 0);
}

function compareVersionsDesc(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (va !== vb) return vb - va;
  }
  return 0;
}

function readCodexTomlDefaults(): {
  codexCliPath?: string;
  model?: string;
  effort?: string;
} {
  const tomlPath = path.join(codexHomeDir(), "config.toml");
  if (!fs.existsSync(tomlPath)) return {};
  try {
    const raw = fs.readFileSync(tomlPath, "utf8");
    const modelMatch = raw.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const effortMatch = raw.match(
      /^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m,
    );
    const cliMatch = raw.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
    return {
      codexCliPath: cliMatch?.[1]?.replace(/\\\\/g, "\\"),
      model: modelMatch?.[1],
      effort: effortMatch?.[1],
    };
  } catch {
    return {};
  }
}

export function loadAvailableModels(): {
  models: ModelInfo[];
  accessibleSlugs: Set<string>;
  defaultModel: string;
  defaultEffort: ReasoningEffort;
} {
  const defaults = readCodexTomlDefaults();
  const cachePath = path.join(codexHomeDir(), "models_cache.json");
  const models: ModelInfo[] = [];
  const accessibleSlugs = new Set<string>();

  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
        models?: Array<{
          slug?: string;
          display_name?: string;
          visibility?: string;
          supported_in_api?: boolean;
          default_reasoning_level?: string;
          supported_reasoning_levels?: Array<{ effort?: string }>;
        }>;
      };
      for (const m of parsed.models ?? []) {
        if (!m.slug) continue;
        if (m.supported_in_api !== false) {
          accessibleSlugs.add(m.slug);
        }
        if (m.visibility && m.visibility !== "list") continue;
        models.push({
          slug: m.slug,
          displayName: m.display_name || m.slug,
          defaultEffort: m.default_reasoning_level || "medium",
          supportedEfforts: (m.supported_reasoning_levels ?? [])
            .map((e) => e.effort)
            .filter((e): e is string => Boolean(e)),
          engine: "codex",
        });
      }
    } catch {
      // Ignore parse error, fall back below
    }
  }

  if (models.length === 0) {
    const fallbackSlug = defaults.model || "gpt-6.2-sol";
    models.push({
      slug: fallbackSlug,
      displayName: fallbackSlug,
      defaultEffort: "medium",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      engine: "codex",
    });
  }

  const validEfforts = new Set<ReasoningEffort>([
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  const rawEffort = (defaults.effort || "medium") as ReasoningEffort;
  const defaultEffort: ReasoningEffort = validEfforts.has(rawEffort)
    ? rawEffort
    : "medium";
  const defaultModel =
    defaults.model &&
    (accessibleSlugs.size === 0 || accessibleSlugs.has(defaults.model))
      ? defaults.model
      : models[0].slug;

  return { models, accessibleSlugs, defaultModel, defaultEffort };
}

let cachedAppxCodexExe: string | null = null;
let appxCheckedAt = 0;

function resolveWindowsStoreCodexExe(forceRefresh = false): string | null {
  if (process.platform !== "win32") return null;
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedAppxCodexExe &&
    now - appxCheckedAt < 300_000 &&
    fs.existsSync(cachedAppxCodexExe)
  ) {
    return cachedAppxCodexExe;
  }
  appxCheckedAt = now;
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object Version, InstallLocation | ConvertTo-Json -Compress",
      ],
      { timeout: 4000, windowsHide: true, encoding: "utf8" },
    ).trim();
    if (!out) {
      cachedAppxCodexExe = null;
      return null;
    }
    const parsed = JSON.parse(out) as
      | { Version?: string; InstallLocation?: string }
      | Array<{ Version?: string; InstallLocation?: string }>;
    const items = (Array.isArray(parsed) ? parsed : [parsed])
      .filter((x) => x && typeof x.InstallLocation === "string" && x.InstallLocation)
      .sort((a, b) =>
        compareVersionsDesc(
          parseVersionTuple(a.Version || "0"),
          parseVersionTuple(b.Version || "0"),
        ),
      );
    for (const item of items) {
      const exe = path.join(item.InstallLocation!, "app", "resources", "codex.exe");
      if (fs.existsSync(exe)) {
        cachedAppxCodexExe = exe;
        return exe;
      }
    }
  } catch {
    // Ignore PowerShell / Appx lookup errors and continue fallback chain
  }
  cachedAppxCodexExe = null;
  return null;
}

export function resolveCodexBinary(forceRefresh = false): string | null {
  const candidates: string[] = [];

  if (
    process.env.CODEX_CLI_PATH &&
    fs.existsSync(process.env.CODEX_CLI_PATH)
  ) {
    return process.env.CODEX_CLI_PATH;
  }

  const toml = readCodexTomlDefaults();
  if (toml.codexCliPath && fs.existsSync(toml.codexCliPath)) {
    return toml.codexCliPath;
  }

  const appxExe = resolveWindowsStoreCodexExe(forceRefresh);
  if (appxExe) {
    return appxExe;
  }

  const windowsApps = path.join(
    process.env.ProgramFiles || "C:\\Program Files",
    "WindowsApps",
  );
  if (fs.existsSync(windowsApps)) {
    try {
      const dirs = fs
        .readdirSync(windowsApps)
        .filter((d) => d.startsWith("OpenAI.Codex_"))
        .sort((a, b) =>
          compareVersionsDesc(parseVersionTuple(a), parseVersionTuple(b)),
        );
      for (const dir of dirs) {
        const exe = path.join(windowsApps, dir, "app", "resources", "codex.exe");
        if (fs.existsSync(exe)) candidates.push(exe);
      }
    } catch {
      // Ignore access issues
    }
  }

  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === "win32"
      ? ["codex.exe", "codex.cmd", "codex"]
      : ["codex"]) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) candidates.push(full);
    }
  }

  const localCodexBin = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "OpenAI",
    "Codex",
    "bin",
  );
  if (fs.existsSync(localCodexBin)) {
    try {
      const entries = fs
        .readdirSync(localCodexBin)
        .map((sub) => path.join(localCodexBin, sub, "codex.exe"))
        .filter((p) => fs.existsSync(p))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      candidates.push(...entries);
    } catch {
      // Ignore
    }
  }

  return candidates[0] ?? null;
}

async function isGitRepository(cwd: string): Promise<boolean> {
  if (!cwd || !fs.existsSync(cwd)) return false;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", cwd, "rev-parse", "--is-inside-work-tree"],
      { timeout: 4000, windowsHide: true },
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // Fall back below
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore
  }
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + `\n... (truncated, total ${text.length} chars)`;
}

function isTransientRateLimitError(msg: string): boolean {
  return /429|rate[_ ]?limit|usage[_ ]?limit|too many requests|timed out|timeout|ECONNRESET|ETIMEDOUT|502|503|overloaded/i.test(
    msg,
  );
}

function isUnsupportedCodexModelError(msg: string): boolean {
  return /model_not_found|model_not_in_accessible_catalog|model is not supported when using Codex with a ChatGPT account/i.test(
    msg,
  );
}

function isQuotaOrAuthFailure(msg: string): boolean {
  return /401|402|403|429|rate[_ ]?limit|usage[_ ]?limit|quota|limit reached|insufficient|balance|unauthorized|authentication_failed|invalid token|尚未加入/i.test(
    msg,
  );
}

function collectRecentRolloutFiles(limit = 8): string[] {
  const sessionsDir = path.join(codexHomeDir(), "sessions");
  if (!fs.existsSync(sessionsDir)) return [];

  const found: Array<{ file: string; mtimeMs: number }> = [];
  const listDesc = (dir: string) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a));

  try {
    for (const year of listDesc(sessionsDir)) {
      const yDir = path.join(sessionsDir, year);
      for (const month of listDesc(yDir)) {
        const mDir = path.join(yDir, month);
        for (const day of listDesc(mDir)) {
          const dDir = path.join(mDir, day);
          const files = fs
            .readdirSync(dDir, { withFileTypes: true })
            .filter(
              (f) =>
                f.isFile() &&
                f.name.startsWith("rollout-") &&
                f.name.endsWith(".jsonl"),
            )
            .map((f) => {
              const full = path.join(dDir, f.name);
              return { file: full, mtimeMs: fs.statSync(full).mtimeMs };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
          found.push(...files);
          if (found.length >= limit) {
            return found
              .sort((a, b) => b.mtimeMs - a.mtimeMs)
              .slice(0, limit)
              .map((x) => x.file);
          }
        }
      }
    }
  } catch {
    // Ignore traversal errors
  }

  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
    .map((x) => x.file);
}

function parseQuotaWindow(
  raw: Record<string, unknown> | null | undefined,
  nowSec: number,
): QuotaWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const rawUsed = Number(raw.used_percent);
  if (!Number.isFinite(rawUsed)) return null;
  const windowMinutes = Number(raw.window_minutes) || 0;
  const resetsAt =
    typeof raw.resets_at === "number" && Number.isFinite(raw.resets_at)
      ? raw.resets_at
      : null;
  const resetPassed = resetsAt !== null && nowSec >= resetsAt;
  const usedPercent = resetPassed ? 0 : Math.min(100, Math.max(0, rawUsed));
  const remainingPercent = Math.round((100 - usedPercent) * 10) / 10;
  return {
    usedPercent: Math.round(usedPercent * 10) / 10,
    remainingPercent,
    windowMinutes,
    resetsAt,
    resetPassed,
  };
}

function formatResetShort(resetsAt: number | null, includeDate = false): string {
  if (!resetsAt) return "未知";
  const d = new Date(resetsAt * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (!includeDate) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${mo}-${day} ${hh}:${mm}`;
}

export function readCodexQuota(
  cooldownUntil: number | null = null,
): CodexQuotaInfo {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const files = collectRecentRolloutFiles(8);

  let latestRateLimits: Record<string, unknown> | null = null;
  let sampledAt: number | null = null;

  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      const readSize = Math.min(stat.size, 262_144);
      const fd = fs.openSync(file, "r");
      let text = "";
      try {
        const buf = Buffer.allocUnsafe(readSize);
        fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
        text = buf.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }

      const lines = text.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const ln = lines[i].trim();
        if (!ln || !ln.includes('"token_count"')) continue;
        try {
          const obj = JSON.parse(ln) as {
            timestamp?: string;
            type?: string;
            payload?: {
              type?: string;
              rate_limits?: Record<string, unknown> | null;
            };
          };
          if (
            obj.type === "event_msg" &&
            obj.payload?.type === "token_count" &&
            obj.payload.rate_limits
          ) {
            latestRateLimits = obj.payload.rate_limits;
            const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
            sampledAt = Number.isFinite(parsedTs) ? parsedTs : stat.mtimeMs;
            break;
          }
        } catch {
          // Ignore partial line
        }
      }
      if (latestRateLimits) break;
    } catch {
      // Try next file
    }
  }

  const activeCooldown =
    cooldownUntil && cooldownUntil > nowMs ? cooldownUntil : null;

  if (!latestRateLimits) {
    return {
      available: false,
      planType: null,
      primary: null,
      secondary: null,
      effectiveRemainingPct: null,
      health: activeCooldown ? "exhausted" : "unknown",
      canAutoUse: !activeCooldown,
      recommendedMaxConcurrency: activeCooldown ? 0 : 2,
      recommendedMaxEffort: activeCooldown ? "low" : "medium",
      hasExtraCredits: false,
      sampledAt: null,
      cooldownUntil: activeCooldown,
      summary: activeCooldown
        ? `限流冷却中 (至 ${formatResetShort(Math.ceil(activeCooldown / 1000))})`
        : "暂无近期 Codex 会话额度采样，按默认均衡策略运行",
    };
  }

  const primary = parseQuotaWindow(
    latestRateLimits.primary as Record<string, unknown> | undefined,
    nowSec,
  );
  const secondary = parseQuotaWindow(
    latestRateLimits.secondary as Record<string, unknown> | undefined,
    nowSec,
  );
  const credits = latestRateLimits.credits as
    | { has_credits?: boolean; unlimited?: boolean; balance?: string | number }
    | undefined;
  const hasExtraCredits = Boolean(
    credits?.unlimited ||
      (credits?.has_credits && Number(credits.balance ?? 0) > 0),
  );
  const planType =
    typeof latestRateLimits.plan_type === "string"
      ? latestRateLimits.plan_type
      : null;
  const limitReachedType = latestRateLimits.rate_limit_reached_type;

  const remainingCandidates: number[] = [];
  if (primary) remainingCandidates.push(primary.remainingPercent);
  if (secondary) remainingCandidates.push(secondary.remainingPercent);
  const effectiveRemainingPct =
    remainingCandidates.length > 0 ? Math.min(...remainingCandidates) : null;

  const neitherResetPassed =
    (!primary || !primary.resetPassed) &&
    (!secondary || !secondary.resetPassed);

  let health: QuotaHealth = "unknown";
  let canAutoUse = true;
  let recommendedMaxConcurrency = 2;
  let recommendedMaxEffort: ReasoningEffort = "medium";

  if (activeCooldown) {
    health = "exhausted";
    canAutoUse = false;
    recommendedMaxConcurrency = 0;
    recommendedMaxEffort = "low";
  } else if (
    !hasExtraCredits &&
    ((limitReachedType != null && neitherResetPassed) ||
      (effectiveRemainingPct !== null && effectiveRemainingPct < 5))
  ) {
    health = "exhausted";
    canAutoUse = false;
    recommendedMaxConcurrency = 0;
    recommendedMaxEffort = "low";
  } else if (
    hasExtraCredits ||
    (effectiveRemainingPct !== null && effectiveRemainingPct >= 50)
  ) {
    health = "abundant";
    canAutoUse = true;
    recommendedMaxConcurrency = 3;
    recommendedMaxEffort = "high";
  } else if (effectiveRemainingPct !== null && effectiveRemainingPct >= 20) {
    health = "moderate";
    canAutoUse = true;
    recommendedMaxConcurrency = 2;
    recommendedMaxEffort = "medium";
  } else if (effectiveRemainingPct !== null) {
    health = "low";
    canAutoUse = true;
    recommendedMaxConcurrency = 1;
    recommendedMaxEffort = "low";
  }

  const pText = primary
    ? `5h剩余 ${primary.remainingPercent}% (重置 ${formatResetShort(primary.resetsAt)})`
    : "5h未知";
  const sText = secondary
    ? `7天剩余 ${secondary.remainingPercent}% (重置 ${formatResetShort(secondary.resetsAt, true)})`
    : "7天未知";

  return {
    available: true,
    planType,
    primary,
    secondary,
    effectiveRemainingPct,
    health,
    canAutoUse,
    recommendedMaxConcurrency,
    recommendedMaxEffort,
    hasExtraCredits,
    sampledAt,
    cooldownUntil: activeCooldown,
    summary: `${pText} | ${sText}`,
  };
}

export function mapPresetToEffort(
  preset?: "fast" | "balanced" | "deep",
  explicit?: ReasoningEffort,
  fallback: ReasoningEffort = "medium",
): ReasoningEffort {
  if (explicit) return explicit;
  if (preset === "fast") return "low";
  if (preset === "balanced") return "medium";
  if (preset === "deep") return "high";
  return fallback;
}

function classifyComplexity(input: DispatchTaskInput): "fast" | "balanced" | "deep" {
  const mode = input.mode || "read-only";
  const text = `${input.name} ${input.role ?? ""} ${input.prompt}`;
  const stepCount = input.steps?.length ?? 0;

  const isDeep =
    mode === "review" ||
    /架构|重构|并发|死锁|安全|漏洞|根因|性能|算法|疑难|迁移|审计|review|audit|security|architect|refactor|concurren|deadlock|race|debug|root cause|memory leak|optimi[sz]e/i.test(
      text,
    ) ||
    stepCount >= 5 ||
    input.prompt.length >= 1200;

  if (isDeep) return "deep";

  const isFast =
    mode === "read-only" &&
    (/总结|梳理|查找|搜索|列出|注释|文档|格式|翻译|检查|目录|结构|readme|summary|list|search|doc|comment|typo|format|explore|inspect/i.test(
      text,
    ) ||
      input.prompt.length < 350 ||
      stepCount <= 2);

  return isFast ? "fast" : "balanced";
}

export function analyzeAndRouteDualEngine(
  input: DispatchTaskInput,
  env: {
    codexAvailable: boolean;
    codexDefaultModel: string;
    codexQuota: CodexQuotaInfo;
    claude: ClaudeEnvironmentInfo;
    settings: OrchestratorSettings;
  },
): {
  engine: TaskEngine;
  model: string;
  effort: ReasoningEffort;
  complexity: "fast" | "balanced" | "deep";
  reason: string;
  autoRouted: boolean;
} {
  const complexity = classifyComplexity(input);
  const mode = input.mode || "read-only";
  const codexReady = env.codexAvailable && env.codexQuota.canAutoUse;
  const claudeReady = env.claude.canAutoUse;

  // Infer engine from explicit model prefix when engine is omitted or "auto"
  let engine: TaskEngine;
  let engineReason = "";
  const reqEngine = input.engine && input.engine !== "auto" ? input.engine : undefined;

  if (reqEngine) {
    engine = reqEngine;
    engineReason = `指定引擎 ${reqEngine}`;
  } else if (input.model?.startsWith("claude")) {
    engine = "claude";
    engineReason = `按模型推断 claude`;
  } else if (input.model?.startsWith("gpt-") || input.model?.startsWith("codex")) {
    engine = "codex";
    engineReason = `按模型推断 codex`;
  } else {
    const strat = env.settings.routingStrategy;
    if (strat === "codex-only") {
      engine = "codex";
      engineReason = "策略: 仅 GPT";
    } else if (strat === "claude-only") {
      engine = "claude";
      engineReason = "策略: 仅 Claude";
    } else if (strat === "quality-first") {
      const clTag = env.claude.activeBackend === "agy" ? "Claude AGY" : "Claude API";
      if (complexity === "deep" && mode !== "review" && claudeReady) {
        engine = "claude";
        engineReason = `质量优先(深度编码/架构 → ${clTag})`;
      } else if (codexReady) {
        engine = "codex";
        engineReason = "质量优先(Plus 订阅协同 → GPT)";
      } else if (claudeReady) {
        engine = "claude";
        engineReason = `跨引擎补位(GPT 不可用 → ${clTag})`;
      } else {
        engine = "codex";
        engineReason = "默认回落 codex";
      }
    } else {
      // cost-smart (default): prefer flat-rate GPT Plus, spill over to Claude (AGY or API) when GPT exhausted
      if (codexReady) {
        engine = "codex";
        const pct = env.codexQuota.effectiveRemainingPct;
        engineReason = `省钱路由(GPT Plus ${pct !== null ? `剩余${pct}%` : "可用"})`;
      } else if (claudeReady) {
        engine = "claude";
        const clTag = env.claude.activeBackend === "agy" ? "Claude AGY" : "Claude API";
        engineReason = `跨引擎补位(GPT额度耗尽 → ${clTag})`;
      } else {
        engine = "codex";
        engineReason = "双引擎均受限";
      }
    }
  }

  const explicitEffort =
    input.effort && input.effort !== "auto" ? input.effort : undefined;

  if (engine === "claude") {
    const cModels = env.claude.models;
    const isAgy = env.claude.activeBackend === "agy";
    const nearCap = isAgy
      ? env.claude.agy.quota.health === "low" ||
        env.claude.agy.quota.health === "exhausted"
      : env.claude.dailyBudgetUsd > 0 &&
        env.claude.dailyCostUsd >= env.claude.dailyBudgetUsd * 0.7;

    let model = input.model || cModels.balanced;
    let effort: ReasoningEffort;

    if (explicitEffort || input.preset) {
      effort = mapPresetToEffort(input.preset, explicitEffort, "medium");
      if (!input.model) {
        model =
          effort === "low"
            ? cModels.fast
            : effort === "high" || effort === "xhigh"
              ? cModels.deep
              : cModels.balanced;
      }
      return {
        engine,
        model,
        effort,
        complexity,
        reason: `${engineReason} · 指定 ${model}/${effort}`,
        autoRouted: !reqEngine,
      };
    }

    if (complexity === "fast") {
      model = input.model || cModels.fast;
      effort = "low";
    } else if (complexity === "balanced") {
      model = input.model || cModels.balanced;
      effort = "medium";
    } else {
      // deep
      if (nearCap) {
        model = input.model || cModels.balanced;
        effort = "medium";
      } else {
        model = input.model || cModels.deep;
        effort = "high";
      }
    }

    const clLabel =
      complexity === "fast" ? "轻量" : complexity === "balanced" ? "中等" : "深度";
    const capLabel = isAgy ? "AGY额度偏低降档" : "日预算接近上限降档";
    const reason =
      nearCap && complexity === "deep"
        ? `${engineReason} · ${capLabel}(${clLabel}): ${model}/${effort}`
        : `${engineReason} · 自动(${clLabel}): ${model}/${effort}`;

    return {
      engine,
      model,
      effort,
      complexity,
      reason,
      autoRouted: true,
    };
  }

  // Codex routing
  const model = input.model || env.codexDefaultModel;
  if (explicitEffort || input.preset) {
    const effort = mapPresetToEffort(
      input.preset,
      explicitEffort,
      env.settings.defaultEffort,
    );
    return {
      engine: "codex",
      model,
      effort,
      complexity,
      reason: `${engineReason} · 指定 ${model}/${effort}`,
      autoRouted: !reqEngine,
    };
  }

  let chosen: ReasoningEffort;
  if (env.codexQuota.health === "low" || env.codexQuota.health === "exhausted") {
    chosen = "low";
  } else if (env.codexQuota.health === "moderate") {
    if (complexity === "fast") chosen = "low";
    else if (complexity === "balanced") chosen = "medium";
    else chosen = mode === "review" ? "high" : "medium";
  } else {
    if (complexity === "fast") chosen = "low";
    else if (complexity === "balanced") chosen = "medium";
    else chosen = "high";
  }

  const clLabel =
    complexity === "fast" ? "轻量" : complexity === "balanced" ? "中等" : "深度";
  const pctText =
    env.codexQuota.effectiveRemainingPct !== null
      ? `剩余${env.codexQuota.effectiveRemainingPct}%`
      : "未采样";
  const downgraded =
    (complexity === "deep" && chosen !== "high") ||
    (complexity === "balanced" && chosen === "low");

  const reason = downgraded
    ? `额度保护降档(${clLabel} × ${pctText}): ${chosen}`
    : `${engineReason} · 自动(${clLabel}): ${chosen}`;

  return {
    engine: "codex",
    model,
    effort: chosen,
    complexity,
    reason,
    autoRouted: true,
  };
}

export class CodexOrchestrator {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly promptDir: string;
  private readonly watchesDir: string;
  private tasks: CodexTask[] = [];
  private settings: OrchestratorSettings;
  private activeChildren = new Map<string, ChildProcess>();
  private timers = new Map<string, NodeJS.Timeout>();
  private postTerminalTimers = new Map<string, NodeJS.Timeout>();
  private retryTimers = new Map<string, NodeJS.Timeout>();
  private waiters = new Set<() => void>();
  private activeWaitFilters = new Map<symbol, { taskIds?: string[]; batchId?: string }>();
  private notifications = new Map<string, CompletionNotification>();
  private deliveredNotificationIds: string[] = [];
  private saveTimer: NodeJS.Timeout | null = null;

  private cachedEnv: CodexEnvironmentInfo | null = null;
  private envCheckedAt = 0;
  private envInFlight: Promise<CodexEnvironmentInfo> | null = null;
  private rateLimitCooldownUntil: number | null = null;
  private claudeCooldownUntil: number | null = null;
  private agyCooldownUntil: number | null = null;
  private cachedAgyProbe: AgyClaudeProbe | null = null;
  private agyModelsCheckedAt = 0;
  private agyUsageCheckedAt = 0;
  private agyTextBuffers = new Map<string, string>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, "runs.json");
    this.promptDir = path.join(dataDir, "prompts");
    this.watchesDir = path.join(dataDir, "watches");
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.promptDir, { recursive: true });
    fs.mkdirSync(this.watchesDir, { recursive: true });

    const { defaultModel, defaultEffort, accessibleSlugs } = loadAvailableModels();
    this.settings = {
      maxConcurrency: 3,
      defaultModel,
      defaultEffort: defaultEffort === "high" ? "medium" : defaultEffort,
      defaultTimeoutSec: 600,
      autoRetryOnRateLimit: true,
      autoOrchestrate: true,
      autoNotify: true,
      routingStrategy: "cost-smart",
      claudeBackend: "auto",
      claudeDailyBudgetUsd: 0,
      claudeMaxTaskBudgetUsd: 0,
      autoFallback: true,
    };

    this.loadState();
    if (accessibleSlugs.size > 0 && !accessibleSlugs.has(this.settings.defaultModel)) {
      this.settings.defaultModel = defaultModel;
    }
  }

  private resolveValidCodexModel(
    requested: string | undefined,
    accessibleSlugs?: Iterable<string>,
    preferredFallback?: string,
  ): { model: string; replacedFrom?: string } {
    const set = new Set(accessibleSlugs ?? []);
    let fallback = preferredFallback || this.settings.defaultModel || "gpt-6.2-sol";
    if (set.size > 0 && !set.has(fallback)) {
      fallback = set.has(this.settings.defaultModel)
        ? this.settings.defaultModel
        : Array.from(set)[0];
    }
    if (!requested) return { model: fallback };
    if (set.size > 0 && !set.has(requested)) {
      return { model: fallback, replacedFrom: requested };
    }
    return { model: requested };
  }

  private loadState(): void {
    if (!fs.existsSync(this.statePath)) return;
    try {
      const raw = JSON.parse(
        fs.readFileSync(this.statePath, "utf8"),
      ) as PersistedState;
      if (raw.settings) {
        const rawDaily = Number(raw.settings.claudeDailyBudgetUsd);
        const rawTask = Number(raw.settings.claudeMaxTaskBudgetUsd);
        const rawBackend = raw.settings.claudeBackend;
        const validBackend: ClaudeBackend =
          rawBackend === "auto" || rawBackend === "agy" || rawBackend === "claude-cli"
            ? rawBackend
            : "auto";
        this.settings = {
          ...this.settings,
          ...raw.settings,
          claudeBackend: validBackend,
          autoNotify:
            raw.settings.autoNotify !== undefined
              ? Boolean(raw.settings.autoNotify)
              : this.settings.autoNotify,
          maxConcurrency: Math.min(
            6,
            Math.max(1, Number(raw.settings.maxConcurrency) || 3),
          ),
          claudeDailyBudgetUsd:
            Number.isFinite(rawDaily) && rawDaily >= 0 ? rawDaily : 0,
          claudeMaxTaskBudgetUsd:
            Number.isFinite(rawTask) && rawTask >= 0 ? rawTask : 0,
        };
      }
      if (Array.isArray(raw.deliveredNotificationIds)) {
        const deduped = new Set<string>();
        for (const id of raw.deliveredNotificationIds) {
          if (typeof id === "string" && id) deduped.add(id);
        }
        this.deliveredNotificationIds = Array.from(deduped).slice(-60);
      }
      if (Array.isArray(raw.tasks)) {
        const now = Date.now();
        this.tasks = raw.tasks.slice(0, MAX_TASKS_STORED).map((t) => {
          const withEngine: CodexTask = {
            ...t,
            engine: t.engine === "claude" ? "claude" : "codex",
          };
          if (withEngine.status === "running" || withEngine.status === "queued") {
            return {
              ...withEngine,
              status: "failed" as TaskStatus,
              phase: "服务重启导致中断",
              error: "MCP server restarted while task was active",
              finishedAt: now,
            };
          }
          return withEngine;
        });
      }
    } catch {
      // Ignore corrupt runs.json
    }
  }

  private scheduleSave(immediate = false): void {
    if (immediate) {
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      this.flushSave();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSave();
    }, 300);
  }

  private flushSave(): void {
    try {
      const payload: PersistedState = {
        settings: this.settings,
        tasks: this.tasks.slice(0, MAX_TASKS_STORED),
        deliveredNotificationIds: this.deliveredNotificationIds.slice(-60),
      };
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmp, this.statePath);
    } catch {
      // Ignore write errors
    }
  }

  private notifyWaiters(): void {
    for (const resolve of Array.from(this.waiters)) {
      resolve();
    }
  }

  private computeTodayClaudeSpendUsd(): number {
    let sum = 0;
    for (const t of this.tasks) {
      if (
        t.engine === "claude" &&
        typeof t.costUsd === "number" &&
        isTodayLocal(t.finishedAt || t.createdAt)
      ) {
        sum += t.costUsd;
      }
    }
    return Math.round(sum * 10000) / 10000;
  }

  private async probeAgyClaude(forceRefresh = false): Promise<AgyClaudeProbe> {
    const now = Date.now();
    const agyPath = resolveAgyBinary();
    if (!agyPath) {
      const empty: AgyClaudeProbe = {
        agyPath: null,
        agyVersion: null,
        rawSlugs: [],
        quota: emptyAgyQuota(this.agyCooldownUntil),
        checkedAt: now,
      };
      this.cachedAgyProbe = empty;
      this.agyModelsCheckedAt = now;
      this.agyUsageCheckedAt = now;
      return empty;
    }

    const prev = this.cachedAgyProbe;
    const sameBin = prev?.agyPath === agyPath;
    const needModels =
      forceRefresh || !sameBin || now - this.agyModelsCheckedAt >= 300_000;
    const needUsage =
      forceRefresh || !sameBin || now - this.agyUsageCheckedAt >= 60_000;

    let agyVersion = sameBin ? prev?.agyVersion ?? null : null;
    let rawSlugs = sameBin ? prev?.rawSlugs ?? [] : [];
    let quota = sameBin
      ? applyAgyQuotaCooldown(prev!.quota, this.agyCooldownUntil)
      : emptyAgyQuota(this.agyCooldownUntil);

    const promises: Array<Promise<void>> = [];

    if (needModels) {
      promises.push(
        (async () => {
          try {
            const { stdout, stderr } = await execFileAsync(
              agyPath,
              ["--version"],
              { timeout: 6000, windowsHide: true },
            );
            const v = (stdout || stderr).trim();
            if (v) agyVersion = v;
          } catch {
            // Keep null or previous version
          }
        })(),
      );
      promises.push(
        (async () => {
          try {
            const { stdout } = await execFileAsync(agyPath, ["models"], {
              timeout: 10_000,
              windowsHide: true,
            });
            const parsed = parseAgyClaudeModels(stdout);
            rawSlugs = parsed.rawSlugs;
            this.agyModelsCheckedAt = Date.now();
          } catch {
            // Keep previous slugs on transient network error if same binary
            if (!sameBin) rawSlugs = [];
          }
        })(),
      );
    }

    if (needUsage) {
      promises.push(
        (async () => {
          try {
            const { stdout } = await execFileAsync(agyPath, ["usage"], {
              timeout: 10_000,
              windowsHide: true,
            });
            quota = parseAgyClaudeUsage(stdout, this.agyCooldownUntil);
            this.agyUsageCheckedAt = Date.now();
          } catch {
            quota = applyAgyQuotaCooldown(quota, this.agyCooldownUntil);
          }
        })(),
      );
    }

    if (promises.length > 0) {
      await Promise.all(promises);
    }

    const probe: AgyClaudeProbe = {
      agyPath,
      agyVersion,
      rawSlugs,
      quota,
      checkedAt: Date.now(),
    };
    this.cachedAgyProbe = probe;
    return probe;
  }

  private buildClaudeEnvSync(
    cliPath: string | null,
    cliVersion: string | null,
    agyProbe?: AgyClaudeProbe | null,
  ): ClaudeEnvironmentInfo {
    const cfg = loadClaudeConfig();
    const nowMs = Date.now();
    const cliCooldownUntil =
      this.claudeCooldownUntil && this.claudeCooldownUntil > nowMs
        ? this.claudeCooldownUntil
        : null;
    const dailyCostUsd = this.computeTodayClaudeSpendUsd();
    const hasDailyCap = this.settings.claudeDailyBudgetUsd > 0;
    const underBudget =
      !hasDailyCap || dailyCostUsd < this.settings.claudeDailyBudgetUsd;
    const cliCanAutoUse = Boolean(
      cliPath && cfg.configured && !cliCooldownUntil && underBudget,
    );

    let cliSummary = "";
    if (!cliPath) {
      cliSummary = "未检测到 claude.exe";
    } else if (!cfg.configured) {
      cliSummary = "未配置 Claude 登录或 API Key";
    } else if (cliCooldownUntil) {
      cliSummary = `API 限流/鉴权冷却中 (至 ${formatResetShort(Math.ceil(cliCooldownUntil / 1000))})`;
    } else if (!underBudget) {
      cliSummary = `今日已达预算上限 ($${dailyCostUsd.toFixed(2)} / $${this.settings.claudeDailyBudgetUsd.toFixed(2)})`;
    } else if (!hasDailyCap) {
      cliSummary = `就绪 (${cfg.baseUrl || "API"} · 今日 $${dailyCostUsd.toFixed(2)} · 无上限)`;
    } else {
      cliSummary = `就绪 (${cfg.baseUrl || "API"} · 今日 $${dailyCostUsd.toFixed(2)} / $${this.settings.claudeDailyBudgetUsd.toFixed(2)})`;
    }

    const cliInfo: ClaudeCliEnvironmentInfo = {
      claudePath: cliPath,
      claudeVersion: cliVersion,
      configured: cfg.configured,
      baseUrl: cfg.baseUrl,
      models: {
        fast: cfg.fastModel,
        balanced: cfg.balancedModel,
        deep: cfg.deepModel,
      },
      availableModels: cfg.availableModels,
      canAutoUse: cliCanAutoUse,
      cooldownUntil: cliCooldownUntil,
      summary: cliSummary,
    };

    const probe = agyProbe ?? this.cachedAgyProbe;
    const agyPath = probe?.agyPath ?? null;
    const agyVersion = probe?.agyVersion ?? null;
    const agyCooldownUntil =
      this.agyCooldownUntil && this.agyCooldownUntil > nowMs
        ? this.agyCooldownUntil
        : null;
    const agyQuota = applyAgyQuotaCooldown(
      probe?.quota ?? emptyAgyQuota(agyCooldownUntil),
      agyCooldownUntil,
    );
    const parsedAgyModels = parseAgyClaudeModels(
      (probe?.rawSlugs ?? []).map((s) => `${s}\t${s}`).join("\n"),
    );
    const agyAvailable = Boolean(
      agyPath && (parsedAgyModels.rawSlugs.length > 0 || agyQuota.available),
    );
    const agyCanAutoUse = Boolean(
      agyAvailable && !agyCooldownUntil && agyQuota.canAutoUse,
    );

    let agySummary = "";
    if (!agyPath) {
      agySummary = "未检测到 agy.exe";
    } else if (!agyAvailable) {
      agySummary = "Antigravity CLI 未登录或无可用 Claude 模型";
    } else if (agyCooldownUntil) {
      agySummary = `Antigravity 冷却中 (至 ${formatResetShort(Math.ceil(agyCooldownUntil / 1000))})`;
    } else if (!agyQuota.canAutoUse) {
      agySummary = `Antigravity 额度不足 (${agyQuota.summary})`;
    } else {
      agySummary = `Antigravity (${agyQuota.summary})`;
    }

    const agyInfo: AgyClaudeEnvironmentInfo = {
      agyPath,
      agyVersion,
      available: agyAvailable,
      canAutoUse: agyCanAutoUse,
      models: {
        fast: parsedAgyModels.fast,
        balanced: parsedAgyModels.balanced,
        deep: parsedAgyModels.deep,
      },
      availableModels: parsedAgyModels.availableModels,
      rawSlugs: parsedAgyModels.rawSlugs,
      quota: agyQuota,
      cooldownUntil: agyCooldownUntil,
      summary: agySummary,
    };

    const backendSetting = this.settings.claudeBackend;
    let activeBackend: "agy" | "claude-cli" | null = null;
    if (backendSetting === "agy") {
      activeBackend = agyInfo.available ? "agy" : null;
    } else if (backendSetting === "claude-cli") {
      activeBackend = cliInfo.claudePath && cliInfo.configured ? "claude-cli" : null;
    } else {
      if (agyInfo.canAutoUse) activeBackend = "agy";
      else if (cliInfo.canAutoUse) activeBackend = "claude-cli";
      else if (agyInfo.available) activeBackend = "agy";
      else if (cliInfo.claudePath && cliInfo.configured) activeBackend = "claude-cli";
      else activeBackend = null;
    }

    const useAgyTop =
      activeBackend === "agy" ||
      (activeBackend === null && backendSetting === "agy");

    const canAutoUse =
      backendSetting === "agy"
        ? agyInfo.canAutoUse
        : backendSetting === "claude-cli"
          ? cliInfo.canAutoUse
          : agyInfo.canAutoUse || cliInfo.canAutoUse;

    return {
      claudePath: useAgyTop ? agyInfo.agyPath : cliInfo.claudePath,
      claudeVersion: useAgyTop
        ? agyInfo.agyVersion
          ? `agy ${agyInfo.agyVersion}`
          : null
        : cliInfo.claudeVersion,
      configured: activeBackend !== null,
      baseUrl: useAgyTop ? "Antigravity" : cliInfo.baseUrl,
      models: useAgyTop ? agyInfo.models : cliInfo.models,
      availableModels: useAgyTop
        ? agyInfo.availableModels
        : cliInfo.availableModels,
      dailyCostUsd,
      dailyBudgetUsd: this.settings.claudeDailyBudgetUsd,
      maxTaskBudgetUsd: this.settings.claudeMaxTaskBudgetUsd,
      cooldownUntil: useAgyTop ? agyInfo.cooldownUntil : cliInfo.cooldownUntil,
      canAutoUse,
      summary: useAgyTop ? agyInfo.summary : cliInfo.summary,
      backendSetting,
      activeBackend,
      agy: agyInfo,
      cli: cliInfo,
    };
  }

  async getEnvironment(forceRefresh = false): Promise<CodexEnvironmentInfo> {
    const now = Date.now();
    const quota = readCodexQuota(this.rateLimitCooldownUntil);

    if (
      !forceRefresh &&
      this.cachedEnv &&
      now - this.envCheckedAt < 30_000 &&
      (!this.cachedEnv.codexPath || fs.existsSync(this.cachedEnv.codexPath))
    ) {
      const claude = this.buildClaudeEnvSync(
        this.cachedEnv.claude.cli.claudePath,
        this.cachedEnv.claude.cli.claudeVersion,
        this.cachedAgyProbe,
      );
      this.cachedEnv = { ...this.cachedEnv, quota, claude };
      return this.cachedEnv;
    }

    if (!forceRefresh && this.envInFlight) {
      return this.envInFlight;
    }

    const refreshTask = (async (): Promise<CodexEnvironmentInfo> => {
      const { models, accessibleSlugs, defaultModel, defaultEffort } =
        loadAvailableModels();
      if (
        accessibleSlugs.size > 0 &&
        !accessibleSlugs.has(this.settings.defaultModel)
      ) {
        this.settings.defaultModel = defaultModel;
      }
      const codexPath = resolveCodexBinary(forceRefresh);
      let codexVersion: string | null = null;
      let loggedIn = false;
      let loginMessage = codexPath ? "未检测" : "未找到 codex.exe";

      const cliPath = resolveClaudeBinary();
      let cliVersion: string | null = null;

      const [agyProbe] = await Promise.all([
        this.probeAgyClaude(forceRefresh),
        (async () => {
          if (!codexPath) return;
          try {
            const { stdout, stderr } = await execFileAsync(
              codexPath,
              ["--version"],
              { timeout: 6000, windowsHide: true },
            );
            codexVersion = (stdout || stderr).trim();
          } catch (err) {
            codexVersion = null;
            loginMessage = `版本检查失败: ${err instanceof Error ? err.message : String(err)}`;
          }

          try {
            const { stdout, stderr } = await execFileAsync(
              codexPath,
              ["login", "status"],
              { timeout: 6000, windowsHide: true },
            );
            const combined = `${stdout}\n${stderr}`.trim();
            loggedIn = /logged in/i.test(combined);
            loginMessage = combined || (loggedIn ? "Logged in" : "Not logged in");
          } catch (err: unknown) {
            const e = err as {
              stdout?: string;
              stderr?: string;
              message?: string;
            };
            const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim();
            loggedIn = /logged in/i.test(combined);
            loginMessage = combined || e.message || "login status failed";
          }
        })(),
        (async () => {
          if (!cliPath) return;
          try {
            const { stdout, stderr } = await execFileAsync(
              cliPath,
              ["--version"],
              { timeout: 6000, windowsHide: true },
            );
            cliVersion = (stdout || stderr).trim();
          } catch {
            cliVersion = null;
          }
        })(),
      ]);

      const claude = this.buildClaudeEnvSync(cliPath, cliVersion, agyProbe);

      this.cachedEnv = {
        codexPath,
        codexVersion,
        loggedIn,
        loginMessage,
        models,
        accessibleSlugs: Array.from(accessibleSlugs),
        defaultModel,
        defaultEffort,
        quota: readCodexQuota(this.rateLimitCooldownUntil),
        claude,
      };
      this.envCheckedAt = Date.now();
      return this.cachedEnv;
    })();

    this.envInFlight = refreshTask;
    try {
      return await refreshTask;
    } finally {
      if (this.envInFlight === refreshTask) {
        this.envInFlight = null;
      }
    }
  }

  getSettings(): OrchestratorSettings {
    return { ...this.settings };
  }

  updateSettings(patch: Partial<OrchestratorSettings>): OrchestratorSettings {
    if (patch.maxConcurrency !== undefined) {
      this.settings.maxConcurrency = Math.min(
        6,
        Math.max(1, Math.round(patch.maxConcurrency)),
      );
    }
    if (patch.defaultModel) {
      this.settings.defaultModel = patch.defaultModel;
    }
    if (patch.defaultEffort) {
      this.settings.defaultEffort = patch.defaultEffort;
    }
    if (patch.defaultTimeoutSec !== undefined) {
      this.settings.defaultTimeoutSec = Math.min(
        1800,
        Math.max(30, Math.round(patch.defaultTimeoutSec)),
      );
    }
    if (patch.autoRetryOnRateLimit !== undefined) {
      this.settings.autoRetryOnRateLimit = Boolean(patch.autoRetryOnRateLimit);
    }
    if (patch.autoOrchestrate !== undefined) {
      this.settings.autoOrchestrate = Boolean(patch.autoOrchestrate);
    }
    if (patch.autoNotify !== undefined) {
      this.settings.autoNotify = Boolean(patch.autoNotify);
    }
    if (patch.routingStrategy !== undefined) {
      this.settings.routingStrategy = patch.routingStrategy;
    }
    if (
      patch.claudeBackend === "auto" ||
      patch.claudeBackend === "agy" ||
      patch.claudeBackend === "claude-cli"
    ) {
      this.settings.claudeBackend = patch.claudeBackend;
      if (this.cachedEnv) {
        this.cachedEnv = {
          ...this.cachedEnv,
          claude: this.buildClaudeEnvSync(
            this.cachedEnv.claude.cli.claudePath,
            this.cachedEnv.claude.cli.claudeVersion,
            this.cachedAgyProbe,
          ),
        };
      }
    }
    if (patch.claudeDailyBudgetUsd !== undefined) {
      const val = Number(patch.claudeDailyBudgetUsd);
      this.settings.claudeDailyBudgetUsd = Number.isFinite(val)
        ? Math.min(1000, Math.max(0, val))
        : 0;
    }
    if (patch.claudeMaxTaskBudgetUsd !== undefined) {
      const val = Number(patch.claudeMaxTaskBudgetUsd);
      this.settings.claudeMaxTaskBudgetUsd = Number.isFinite(val)
        ? Math.min(200, Math.max(0, val))
        : 0;
    }
    if (patch.autoFallback !== undefined) {
      this.settings.autoFallback = Boolean(patch.autoFallback);
    }
    this.scheduleSave(true);
    this.pumpQueue();
    return this.getSettings();
  }

  getDataDir(): string {
    return this.dataDir;
  }

  private writeWatchFileAtomic(filePath: string, data: unknown): void {
    try {
      fs.mkdirSync(this.watchesDir, { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Best-effort watch signal write
    }
  }

  private pruneWatchesDir(): void {
    try {
      const entries = fs
        .readdirSync(this.watchesDir, { withFileTypes: true })
        .filter(
          (e) =>
            e.isFile() &&
            e.name !== "latest-dispatch.json" &&
            e.name !== "hook-bindings.json" &&
            !e.name.endsWith(".tmp"),
        )
        .map((e) => {
          const full = path.join(this.watchesDir, e.name);
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs };
          } catch {
            return { full, mtimeMs: 0 };
          }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (entries.length > 80) {
        for (const old of entries.slice(80)) {
          try {
            fs.unlinkSync(old.full);
          } catch {
            // Ignore unlink error
          }
        }
      }
    } catch {
      // Ignore prune error
    }
  }

  async dispatchBatch(
    inputs: DispatchTaskInput[],
    options?: {
      batchTitle?: string;
      defaultCwd?: string;
      respectQuota?: boolean;
      notify?: boolean;
    },
  ): Promise<{
    batchId: string;
    watchId: string;
    tasks: CodexTask[];
    skippedDueToQuota?: boolean;
    quota: CodexQuotaInfo;
    claude: ClaudeEnvironmentInfo;
  }> {
    const env = await this.getEnvironment(false);
    const respectQuota = options?.respectQuota ?? true;
    const codexReady = Boolean(env.codexPath && env.loggedIn && env.quota.canAutoUse);
    const claudeReady = env.claude.canAutoUse;

    if (respectQuota) {
      const strat = this.settings.routingStrategy;
      const anyRequestedExplicit = inputs.some((x) => x.engine && x.engine !== "auto");
      if (!anyRequestedExplicit) {
        const blocked =
          (strat === "codex-only" && !codexReady) ||
          (strat === "claude-only" && !claudeReady) ||
          (!codexReady && !claudeReady);
        if (blocked) {
          return {
            batchId: "",
            watchId: "",
            tasks: [],
            skippedDueToQuota: true,
            quota: env.quota,
            claude: env.claude,
          };
        }
      }
    }

    const batchId = `batch_${crypto.randomBytes(4).toString("hex")}`;
    const watchId = sanitizeWatchId(batchId);
    const created: CodexTask[] = [];
    const now = Date.now();

    for (let i = 0; i < inputs.length; i++) {
      const item = inputs[i];
      const steps: TaskStep[] = (item.steps ?? [])
        .map((s) => s.trim())
        .filter(Boolean)
        .map((label) => ({ label, status: "pending" as StepStatus }));

      const route = analyzeAndRouteDualEngine(item, {
        codexAvailable: Boolean(env.codexPath && env.loggedIn),
        codexDefaultModel: this.settings.defaultModel,
        codexQuota: env.quota,
        claude: env.claude,
        settings: this.settings,
      });

      let modelReplacedMsg: string | null = null;
      if (route.engine === "codex") {
        const modelCheck = this.resolveValidCodexModel(
          route.model,
          env.accessibleSlugs,
          env.defaultModel,
        );
        if (modelCheck.replacedFrom) {
          route.model = modelCheck.model;
          route.reason = `${route.reason} · 模型 ${modelCheck.replacedFrom} 不可用→${modelCheck.model}`;
          modelReplacedMsg = `模型 "${modelCheck.replacedFrom}" 不在当前 ChatGPT 可用目录中，已自动切换为 "${modelCheck.model}"`;
        }
      }

      const resolvedClaudeBackend: "agy" | "claude-cli" | undefined =
        route.engine === "claude"
          ? env.claude.activeBackend ??
            (this.settings.claudeBackend === "claude-cli"
              ? "claude-cli"
              : "agy")
          : undefined;

      const task: CodexTask = {
        id: `${route.engine === "claude" ? "cld" : "gpt"}_${crypto.randomBytes(4).toString("hex")}`,
        batchId,
        batchTitle: options?.batchTitle,
        engine: route.engine,
        claudeBackend: resolvedClaudeBackend,
        name:
          item.name.trim() ||
          `${route.engine === "claude" ? "Claude" : "GPT"} Worker ${i + 1}`,
        role:
          item.role?.trim() ||
          (item.mode === "review" ? "Code Reviewer" : "Subagent"),
        prompt: item.prompt,
        cwd: item.cwd || options?.defaultCwd || process.cwd(),
        mode: item.mode || "read-only",
        worktree: Boolean(item.worktree),
        model: route.model,
        effort: route.effort,
        autoRouted: route.autoRouted,
        routeReason: route.reason,
        steps,
        status: "queued",
        progress: 2,
        phase: "排队等待并发槽位",
        createdAt: now + i,
        retryCount: 0,
        timeoutSec: Math.min(
          1800,
          Math.max(30, item.timeoutSec ?? this.settings.defaultTimeoutSec),
        ),
        usage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        changedFiles: [],
        logs: [
          {
            ts: now,
            kind: "info",
            text: `已入队 [${route.engine.toUpperCase()}] · ${route.reason}`,
          },
          ...(modelReplacedMsg
            ? [{ ts: now, kind: "info" as const, text: modelReplacedMsg }]
            : []),
        ],
      };
      created.push(task);
    }

    this.tasks = [...created, ...this.tasks].slice(0, MAX_TASKS_STORED);
    if (options?.notify !== false && created.length > 0) {
      const notifId = `batch:${batchId}`;
      const title =
        options?.batchTitle?.trim() ||
        (created.length === 1 ? created[0].name : `${created.length} 个子代理`);
      const dispatchedAt = Date.now();
      this.notifications.set(notifId, {
        id: notifId,
        watchId,
        kind: "batch",
        batchId,
        taskIds: created.map((t) => t.id),
        title,
        createdAt: dispatchedAt,
        attempts: 0,
      });
      this.writeWatchFileAtomic(
        path.join(this.watchesDir, "latest-dispatch.json"),
        {
          watchId,
          notifId,
          kind: "batch",
          batchId,
          taskIds: created.map((t) => t.id),
          title,
          createdAt: dispatchedAt,
          timeoutSec: Math.max(...created.map((t) => t.timeoutSec), 600),
        },
      );
    }
    this.scheduleSave(true);
    this.pumpQueue();
    return {
      batchId,
      watchId,
      tasks: created,
      quota: env.quota,
      claude: env.claude,
    };
  }

  async resumeTask(
    taskId: string,
    prompt: string,
    options?: { steps?: string[]; timeoutSec?: number; notify?: boolean },
  ): Promise<{ task: CodexTask; watchId: string }> {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.threadId) {
      throw new Error(
        `Task ${taskId} (${task.name}) has no saved session/threadId to resume.`,
      );
    }
    if (task.status === "running" || task.status === "queued") {
      throw new Error(`Task ${taskId} is currently ${task.status}.`);
    }

    task.prompt = prompt;
    if (options?.steps) {
      task.steps = options.steps
        .map((s) => s.trim())
        .filter(Boolean)
        .map((label) => ({ label, status: "pending" as StepStatus }));
    }
    if (options?.timeoutSec) {
      task.timeoutSec = Math.min(1800, Math.max(30, options.timeoutSec));
    }
    task.status = "queued";
    task.progress = 5;
    task.phase = "恢复会话排队中";
    task.error = undefined;
    task.finishedAt = undefined;
    this.appendLog(
      task,
      "info",
      `追问 (${task.threadId.slice(0, 8)}): ${truncateText(prompt.replace(/\s+/g, " "), 180)}`,
    );
    const watchId = sanitizeWatchId(
      `resume_${task.id}_${Date.now().toString(36)}`,
    );
    if (options?.notify !== false) {
      const notifId = `resume:${task.id}:${Date.now().toString(36)}`;
      const dispatchedAt = Date.now();
      this.notifications.set(notifId, {
        id: notifId,
        watchId,
        kind: "resume",
        taskIds: [task.id],
        title: task.name,
        createdAt: dispatchedAt,
        attempts: 0,
      });
      this.writeWatchFileAtomic(
        path.join(this.watchesDir, "latest-dispatch.json"),
        {
          watchId,
          notifId,
          kind: "resume",
          taskIds: [task.id],
          title: task.name,
          createdAt: dispatchedAt,
          timeoutSec: task.timeoutSec,
        },
      );
    }
    this.scheduleSave(true);
    this.pumpQueue();
    return { task, watchId };
  }

  retryTask(taskId: string): CodexTask {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === "running" || task.status === "queued") {
      return task;
    }
    task.status = "queued";
    task.progress = 3;
    task.phase = "手动重试排队中";
    task.error = undefined;
    task.finishedAt = undefined;
    task.retryCount = 0;
    for (const s of task.steps) s.status = "pending";
    this.appendLog(task, "info", "用户触发重试");
    this.refreshCompletionNotifications();
    this.scheduleSave(true);
    this.pumpQueue();
    return task;
  }

  cancelTask(taskId: string): boolean {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return false;
    const retryTimer = this.retryTimers.get(taskId);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.retryTimers.delete(taskId);
    }

    if (task.status === "queued") {
      task.status = "cancelled";
      task.phase = "已取消";
      task.finishedAt = Date.now();
      this.appendLog(task, "info", "任务在排队阶段被取消");
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      return true;
    }

    if (task.status === "running") {
      task.status = "cancelled";
      task.phase = "正在停止...";
      task.finishedAt = Date.now();
      this.appendLog(task, "info", "任务已取消");
      const child = this.activeChildren.get(taskId);
      if (child) killProcessTree(child);
      this.cleanupTaskTimer(taskId);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      this.pumpQueue();
      return true;
    }

    return false;
  }

  cancelAllActive(): number {
    let count = 0;
    for (const t of this.tasks) {
      if (t.status === "queued" || t.status === "running") {
        if (this.cancelTask(t.id)) count++;
      }
    }
    return count;
  }

  clearFinished(): number {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter(
      (t) => t.status === "running" || t.status === "queued",
    );
    this.refreshCompletionNotifications();
    this.scheduleSave(true);
    return before - this.tasks.length;
  }

  getTasks(filter?: { taskIds?: string[]; batchId?: string }): CodexTask[] {
    let list = this.tasks;
    if (filter?.batchId) {
      list = list.filter((t) => t.batchId === filter.batchId);
    }
    if (filter?.taskIds && filter.taskIds.length > 0) {
      const set = new Set(filter.taskIds);
      list = list.filter((t) => set.has(t.id));
    }
    return list;
  }

  async waitForTasks(
    filter: { taskIds?: string[]; batchId?: string },
    waitSec = 0,
  ): Promise<CodexTask[]> {
    const clampedSec = Math.min(60, Math.max(0, waitSec));
    const token = Symbol("waiter");
    this.activeWaitFilters.set(token, filter);
    try {
      if (clampedSec <= 0) {
        const watched = this.getTasks(filter);
        this.markNotificationsDeliveredByPoll(watched);
        return watched;
      }

      const deadline = Date.now() + clampedSec * 1000;
      while (true) {
        const watched = this.getTasks(filter);
        const anyActive = watched.some(
          (t) => !this.isTaskDefinitivelyTerminal(t),
        );
        if (!anyActive || watched.length === 0) {
          this.markNotificationsDeliveredByPoll(watched);
          return watched;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          this.markNotificationsDeliveredByPoll(watched);
          return watched;
        }
        await new Promise<void>((resolve) => {
          const onWake = () => {
            clearTimeout(timer);
            this.waiters.delete(onWake);
            resolve();
          };
          const timer = setTimeout(() => {
            this.waiters.delete(onWake);
            resolve();
          }, Math.min(remaining, 1500));
          this.waiters.add(onWake);
        });
      }
    } finally {
      this.activeWaitFilters.delete(token);
    }
  }

  private isTaskDefinitivelyTerminal(t: CodexTask): boolean {
    return (
      t.status === "completed" ||
      t.status === "cancelled" ||
      (t.status === "failed" &&
        !this.activeChildren.has(t.id) &&
        !this.retryTimers.has(t.id))
    );
  }

  private recordDeliveredNotificationId(id: string): void {
    if (!this.deliveredNotificationIds.includes(id)) {
      this.deliveredNotificationIds.push(id);
      if (this.deliveredNotificationIds.length > 60) {
        this.deliveredNotificationIds = this.deliveredNotificationIds.slice(-60);
      }
    }
  }

  private refreshCompletionNotifications(): void {
    const now = Date.now();
    for (const n of this.notifications.values()) {
      if (n.deliveredAt) continue;
      const tasks = n.taskIds
        .map((id) => this.tasks.find((t) => t.id === id))
        .filter((t): t is CodexTask => Boolean(t));
      if (tasks.length === 0) {
        n.deliveredAt = now;
        n.deliveredVia = "manual";
        n.claimedAt = undefined;
        this.recordDeliveredNotificationId(n.id);
        continue;
      }
      const allTerminal = tasks.every((t) => this.isTaskDefinitivelyTerminal(t));
      const donePath = path.join(this.watchesDir, `${n.watchId}.done.json`);
      const deliveredPath = path.join(this.watchesDir, `${n.watchId}.delivered`);
      if (allTerminal) {
        n.readyAt = n.readyAt ?? now;
        if (!fs.existsSync(donePath)) {
          this.writeWatchFileAtomic(donePath, {
            watchId: n.watchId,
            notifId: n.id,
            kind: n.kind,
            batchId: n.batchId,
            taskIds: [...n.taskIds],
            title: n.title,
            completedAt: n.readyAt,
            summaryText: this.formatCompletionNotificationText(n, tasks),
            tasks: tasks.map((t) => ({
              id: t.id,
              name: t.name,
              engine: t.engine,
              model: t.model,
              status: t.status,
              durationSec: t.startedAt
                ? Math.max(
                    0,
                    Math.round(((t.finishedAt ?? now) - t.startedAt) / 1000),
                  )
                : 0,
              costUsd: t.costUsd,
              changedFiles: [...t.changedFiles],
              error: t.error,
            })),
          });
          this.pruneWatchesDir();
        }
      } else {
        n.readyAt = undefined;
        n.claimedAt = undefined;
        try {
          if (fs.existsSync(donePath)) fs.unlinkSync(donePath);
        } catch {
          // Ignore unlink error
        }
        try {
          if (fs.existsSync(deliveredPath)) fs.unlinkSync(deliveredPath);
        } catch {
          // Ignore unlink error
        }
      }
    }

    const deliveredEntries = Array.from(this.notifications.values())
      .filter((n) => n.deliveredAt)
      .sort((a, b) => (a.deliveredAt ?? 0) - (b.deliveredAt ?? 0));
    if (deliveredEntries.length > 60) {
      for (const old of deliveredEntries.slice(0, deliveredEntries.length - 60)) {
        this.notifications.delete(old.id);
      }
    }
  }

  private getWatcherState(watchId: string): "delivered" | "watching" | "none" {
    const deliveredPath = path.join(this.watchesDir, `${watchId}.delivered`);
    if (fs.existsSync(deliveredPath)) return "delivered";
    const watchingPath = path.join(this.watchesDir, `${watchId}.watching`);
    if (fs.existsSync(watchingPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(watchingPath, "utf8")) as {
          pid?: number;
          startedAt?: number;
        };
        const ageMs =
          typeof raw.startedAt === "number" ? Date.now() - raw.startedAt : 0;
        if (
          ageMs < 45 * 60_000 &&
          typeof raw.pid === "number" &&
          isPidAlive(raw.pid)
        ) {
          return "watching";
        }
      } catch {
        // Stale or corrupt .watching file
      }
      try {
        fs.unlinkSync(watchingPath);
      } catch {
        // Ignore unlink error
      }
    }
    return "none";
  }

  private markWatchDelivered(n: CompletionNotification, now: number): void {
    const deliveredPath = path.join(this.watchesDir, `${n.watchId}.delivered`);
    this.writeWatchFileAtomic(deliveredPath, {
      watchId: n.watchId,
      deliveredAt: now,
      via: n.deliveredVia ?? "poll",
    });
  }

  private isWatchedByActiveWaiter(n: CompletionNotification): boolean {
    if (this.activeWaitFilters.size === 0) return false;
    for (const f of this.activeWaitFilters.values()) {
      const noFilter = !f.batchId && (!f.taskIds || f.taskIds.length === 0);
      if (noFilter) return true;
      if (f.batchId && n.batchId && f.batchId === n.batchId) return true;
      if (f.taskIds && f.taskIds.length > 0) {
        const set = new Set(f.taskIds);
        if (n.taskIds.some((id) => set.has(id))) return true;
      }
    }
    return false;
  }

  private markNotificationsDeliveredByPoll(watched: CodexTask[]): void {
    if (watched.length === 0) return;
    this.refreshCompletionNotifications();
    const byId = new Map(watched.map((t) => [t.id, t]));
    let changed = false;
    const now = Date.now();
    for (const n of this.notifications.values()) {
      if (n.deliveredAt) continue;
      const allWatchedAndTerminal = n.taskIds.every((id) => {
        const t = byId.get(id);
        return t ? this.isTaskDefinitivelyTerminal(t) : false;
      });
      if (allWatchedAndTerminal) {
        n.deliveredAt = now;
        n.deliveredVia = "poll";
        n.claimedAt = undefined;
        this.recordDeliveredNotificationId(n.id);
        this.markWatchDelivered(n, now);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleSave(true);
    }
  }

  getPendingNotifications(now = Date.now()): PendingNotificationView[] {
    this.refreshCompletionNotifications();
    if (!this.settings.autoNotify) return [];
    const out: PendingNotificationView[] = [];
    let changed = false;
    for (const n of this.notifications.values()) {
      if (n.deliveredAt) continue;
      const ws = this.getWatcherState(n.watchId);
      if (ws === "delivered") {
        n.deliveredAt = now;
        n.deliveredVia = "watcher";
        n.claimedAt = undefined;
        this.recordDeliveredNotificationId(n.id);
        changed = true;
        continue;
      }
      if (ws === "watching") continue;
      if (n.readyAt === undefined) continue;
      if (n.attempts >= 5) continue;
      if (this.isWatchedByActiveWaiter(n)) continue;
      const ageMs = now - n.readyAt;
      if (ageMs < 1200) continue;
      if (n.claimedAt && now - n.claimedAt <= 15_000) continue;
      out.push({
        id: n.id,
        kind: n.kind,
        batchId: n.batchId,
        taskIds: [...n.taskIds],
        title: n.title,
        readyAt: n.readyAt,
        ageMs,
      });
    }
    if (changed) {
      this.scheduleSave(true);
    }
    out.sort((a, b) => a.readyAt - b.readyAt);
    return out;
  }

  getDeliveredNotificationIds(): string[] {
    return [...this.deliveredNotificationIds];
  }

  private formatCompletionNotificationText(
    n: CompletionNotification,
    tasks: CodexTask[],
  ): string {
    const fmtDur = (t: CodexTask): string => {
      if (!t.startedAt) return "-";
      const sec = Math.max(
        0,
        Math.round(((t.finishedAt ?? Date.now()) - t.startedAt) / 1000),
      );
      if (sec < 60) return `${sec}s`;
      return `${Math.floor(sec / 60)}m${sec % 60}s`;
    };

    if (tasks.length === 1) {
      const t = tasks[0];
      const eng = t.engine === "claude" ? "Claude" : "GPT";
      const dur = fmtDur(t);
      const costPart =
        typeof t.costUsd === "number" && t.costUsd > 0
          ? ` · $${t.costUsd.toFixed(4)}`
          : "";
      if (t.status === "completed") {
        const filesPart =
          t.changedFiles.length > 0
            ? ` · 改动 ${t.changedFiles.length} 个文件`
            : "";
        return `[AI Orchestrator] 子代理「${t.name}」已完成（${eng} · ${dur}${costPart}${filesPart}）\n请调用 \`workers_status\`（taskIds: ["${t.id}"], waitSec: 0）获取完整结果并向用户简洁汇报。`;
      }
      const statusWord = t.status === "cancelled" ? "已取消" : "执行失败";
      const shortErr = t.error
        ? ` · ${truncateText(t.error.replace(/\s+/g, " "), 80)}`
        : "";
      return `[AI Orchestrator] 子代理「${t.name}」${statusWord}（${eng} · ${dur}${shortErr}）\n请调用 \`workers_status\`（taskIds: ["${t.id}"], waitSec: 0）查看详情并决定重试或原生处理。`;
    }

    const okCount = tasks.filter((t) => t.status === "completed").length;
    const failCount = tasks.filter((t) => t.status === "failed").length;
    const cancelCount = tasks.filter((t) => t.status === "cancelled").length;
    const extraParts: string[] = [];
    if (failCount > 0) extraParts.push(`失败 ${failCount}`);
    if (cancelCount > 0) extraParts.push(`取消 ${cancelCount}`);
    const failPart = extraParts.length > 0 ? ` · ${extraParts.join(" · ")}` : "";
    const minStart = tasks.reduce(
      (min, t) => (t.startedAt && t.startedAt < min ? t.startedAt : min),
      Infinity,
    );
    const maxFinish = tasks.reduce(
      (max, t) => (t.finishedAt && t.finishedAt > max ? t.finishedAt : max),
      0,
    );
    const maxDurSec =
      Number.isFinite(minStart) && maxFinish > minStart
        ? Math.round((maxFinish - minStart) / 1000)
        : 0;
    const maxDur =
      maxDurSec >= 60
        ? `${Math.floor(maxDurSec / 60)}m${maxDurSec % 60}s`
        : `${maxDurSec}s`;

    const lines = [
      `[AI Orchestrator] 批次「${n.title}」已结束（完成 ${okCount}/${tasks.length}${failPart} · 用时 ${maxDur}）`,
      ...tasks.map((t) => {
        const eng = t.engine === "claude" ? "Claude" : "GPT";
        const statusZh =
          t.status === "completed"
            ? "已完成"
            : t.status === "cancelled"
              ? "已取消"
              : "失败";
        const costPart =
          typeof t.costUsd === "number" && t.costUsd > 0
            ? ` · $${t.costUsd.toFixed(4)}`
            : "";
        return `- ${t.name} (${eng} · ${statusZh} · ${fmtDur(t)}${costPart})`;
      }),
    ];
    if (n.batchId) {
      lines.push(
        `请调用 \`workers_status\`（batchId: "${n.batchId}", waitSec: 0）获取完整结果并向用户简洁汇报。`,
      );
    } else {
      lines.push(
        `请调用 \`workers_status\`（taskIds: ${JSON.stringify(n.taskIds)}, waitSec: 0）获取完整结果并向用户简洁汇报。`,
      );
    }
    return lines.join("\n");
  }

  claimNotification(id: string): {
    claimed: boolean;
    id: string;
    text?: string;
    reason?: string;
  } {
    this.refreshCompletionNotifications();
    if (!this.settings.autoNotify) {
      return { claimed: false, id, reason: "autoNotify disabled" };
    }
    const n = this.notifications.get(id);
    if (!n) {
      return { claimed: false, id, reason: "not found" };
    }
    if (n.deliveredAt) {
      return { claimed: false, id, reason: "already delivered" };
    }
    if (n.readyAt === undefined) {
      return { claimed: false, id, reason: "not ready" };
    }
    if (n.attempts >= 5) {
      return { claimed: false, id, reason: "max attempts reached" };
    }
    if (this.isWatchedByActiveWaiter(n)) {
      return { claimed: false, id, reason: "watched by active waiter" };
    }
    const now = Date.now();
    if (n.claimedAt && now - n.claimedAt <= 15_000) {
      return { claimed: false, id, reason: "already claimed" };
    }
    const tasks = n.taskIds
      .map((tid) => this.tasks.find((t) => t.id === tid))
      .filter((t): t is CodexTask => Boolean(t));
    if (tasks.length === 0) {
      return { claimed: false, id, reason: "tasks missing" };
    }

    n.claimedAt = now;
    n.attempts += 1;
    return {
      claimed: true,
      id,
      text: this.formatCompletionNotificationText(n, tasks),
    };
  }

  ackNotification(id: string, via: "ui" | "manual" = "ui"): boolean {
    const now = Date.now();
    const n = this.notifications.get(id);
    if (!n) {
      this.recordDeliveredNotificationId(id);
      this.scheduleSave(true);
      return false;
    }
    n.deliveredAt = now;
    n.deliveredVia = via;
    n.claimedAt = undefined;
    this.recordDeliveredNotificationId(id);
    this.markWatchDelivered(n, now);
    this.scheduleSave(true);
    return true;
  }

  nackNotification(id: string, error?: string): boolean {
    const n = this.notifications.get(id);
    if (!n) return false;
    n.claimedAt = undefined;
    if (error) n.lastError = error;
    return true;
  }

  ackNotificationsForTask(taskId: string): number {
    let count = 0;
    const now = Date.now();
    for (const n of this.notifications.values()) {
      if (!n.deliveredAt && n.taskIds.includes(taskId)) {
        n.deliveredAt = now;
        n.deliveredVia = "manual";
        n.claimedAt = undefined;
        this.recordDeliveredNotificationId(n.id);
        this.markWatchDelivered(n, now);
        count++;
      }
    }
    if (count > 0) {
      this.scheduleSave(true);
    }
    return count;
  }

  async getSnapshot(options?: {
    includeLogs?: boolean;
    taskLimit?: number;
  }): Promise<DashboardSnapshot> {
    const now = Date.now();
    const pendingNotifications = this.getPendingNotifications(now);
    const env = await this.getEnvironment(false);
    const includeLogs = options?.includeLogs ?? true;
    const limit = options?.taskLimit ?? 30;

    let queued = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    let progressSum = 0;
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;

    for (const t of this.tasks) {
      if (t.status === "queued") queued++;
      else if (t.status === "running") running++;
      else if (t.status === "completed") completed++;
      else if (t.status === "failed") failed++;
      else if (t.status === "cancelled") cancelled++;
      progressSum += t.progress;
      totalInputTokens += t.usage.inputTokens;
      totalCachedTokens += t.usage.cachedInputTokens;
      totalOutputTokens += t.usage.outputTokens;
      if (typeof t.costUsd === "number") totalCostUsd += t.costUsd;
    }

    const total = this.tasks.length;
    const overallProgress = total > 0 ? Math.round(progressSum / total) : 0;

    const tasks = this.tasks.slice(0, limit).map((t) => ({
      ...t,
      prompt: truncateText(t.prompt, 2000),
      finalMessage: t.finalMessage
        ? truncateText(t.finalMessage, MAX_FINAL_MSG_IN_SNAPSHOT)
        : undefined,
      logs: includeLogs ? t.logs.slice(-30) : [],
    }));

    return {
      environment: {
        codexPath: env.codexPath,
        codexVersion: env.codexVersion,
        loggedIn: env.loggedIn,
        loginMessage: env.loginMessage,
        models: env.models,
        quota: env.quota,
        claude: env.claude,
      },
      settings: this.getSettings(),
      summary: {
        total,
        queued,
        running,
        completed,
        failed,
        cancelled,
        overallProgress,
        totalInputTokens,
        totalCachedTokens,
        totalOutputTokens,
        totalCostUsd: Math.round(totalCostUsd * 10000) / 10000,
      },
      tasks,
      pendingNotifications,
      deliveredNotificationIds: this.getDeliveredNotificationIds(),
      serverTime: now,
    };
  }

  private pumpQueue(): void {
    const runningCount = this.tasks.filter(
      (t) => t.status === "running",
    ).length;
    const quota = readCodexQuota(this.rateLimitCooldownUntil);
    const effectiveCap =
      this.settings.autoOrchestrate && quota.recommendedMaxConcurrency > 0
        ? Math.min(
            this.settings.maxConcurrency,
            quota.recommendedMaxConcurrency,
          )
        : this.settings.maxConcurrency;
    const availableSlots = Math.max(0, effectiveCap - runningCount);
    if (availableSlots === 0) return;

    const queuedTasks = this.tasks
      .filter((t) => t.status === "queued")
      .slice()
      .reverse();

    for (let i = 0; i < Math.min(availableSlots, queuedTasks.length); i++) {
      const next = queuedTasks[i];
      if (next.engine === "claude") {
        void this.startClaudeTask(next);
      } else {
        void this.startCodexTask(next);
      }
    }
  }

  private async startCodexTask(task: CodexTask): Promise<void> {
    if (task.status !== "queued") return;

    let env = await this.getEnvironment(false);
    if (!env.codexPath || !fs.existsSync(env.codexPath)) {
      env = await this.getEnvironment(true);
    }
    if (!env.codexPath) {
      task.status = "failed";
      task.phase = "未找到 codex.exe";
      task.error =
        "未能定位 codex.exe。请确认已安装 Codex Desktop 或 `@openai/codex` CLI。";
      task.finishedAt = Date.now();
      this.appendLog(task, "error", task.error);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      return;
    }

    if (!fs.existsSync(task.cwd)) {
      task.status = "failed";
      task.phase = "工作目录不存在";
      task.error = `Working directory does not exist: ${task.cwd}`;
      task.finishedAt = Date.now();
      this.appendLog(task, "error", task.error);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      return;
    }

    task.status = "running";
    task.startedAt = Date.now();
    task.progress = Math.max(task.progress, 5);
    task.phase = "启动 Codex 会话...";
    this.scheduleSave();

    const isGit = await isGitRepository(task.cwd);
    const useResume = Boolean(task.threadId);
    const lastMsgFile = path.join(this.promptDir, `${task.id}.last.txt`);

    let finalPrompt = this.buildEffectivePrompt(task);
    if (finalPrompt.length > 20_000) {
      const promptFile = path.join(this.promptDir, `${task.id}.prompt.md`);
      fs.writeFileSync(promptFile, finalPrompt, "utf8");
      finalPrompt = `Please read and execute the complete instructions in "${promptFile}".`;
    } else if (finalPrompt.startsWith("-")) {
      finalPrompt = `\n${finalPrompt}`;
    }

    const modelCheck = this.resolveValidCodexModel(
      task.model,
      env.accessibleSlugs,
      env.defaultModel,
    );
    if (modelCheck.replacedFrom) {
      task.model = modelCheck.model;
      this.appendLog(
        task,
        "info",
        `模型 "${modelCheck.replacedFrom}" 不在当前可用目录中，已自动切换为 "${modelCheck.model}"`,
      );
    }

    const args: string[] = ["exec"];
    if (useResume && task.threadId) {
      args.push("resume", task.threadId, "--json");
      if (task.model) args.push("-m", task.model);
      args.push("-c", `model_reasoning_effort="${task.effort}"`);
      if (!isGit) args.push("--skip-git-repo-check");
      args.push("-o", lastMsgFile, finalPrompt);
    } else {
      args.push("--json", "-C", task.cwd);
      const sandboxMode =
        task.mode === "workspace-write" ? "workspace-write" : "read-only";
      args.push("-s", sandboxMode);
      if (task.model) args.push("-m", task.model);
      args.push("-c", `model_reasoning_effort="${task.effort}"`);
      if (task.worktree) {
        if (isGit && task.mode === "workspace-write") {
          args.push("--worktree");
        } else {
          this.appendLog(
            task,
            "info",
            isGit
              ? "read-only 模式无需 --worktree，已跳过"
              : "当前目录非 Git 仓库，已自动跳过 --worktree",
          );
        }
      }
      if (!isGit) args.push("--skip-git-repo-check");
      args.push("-o", lastMsgFile, finalPrompt);
    }

    this.appendLog(
      task,
      "info",
      `启动 GPT 进程 (${useResume ? "resume" : task.mode}, model=${task.model}, effort=${task.effort})`,
    );

    const child = spawn(env.codexPath, args, {
      cwd: task.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.activeChildren.set(task.id, child);
    this.armTimeout(task, child);

    let stdoutBuf = "";
    let stderrText = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        this.processCodexJsonLine(task, line, child, lastMsgFile);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
      if (stderrText.length > 8000) stderrText = stderrText.slice(-8000);
    });

    child.on("error", (err) => {
      this.handleSpawnError(task, err);
    });

    child.on("close", (code) => {
      this.activeChildren.delete(task.id);
      this.cleanupTaskTimer(task.id);

      if (stdoutBuf.trim()) {
        this.processCodexJsonLine(task, stdoutBuf, child, lastMsgFile);
      }

      if (!task.finalMessage && fs.existsSync(lastMsgFile)) {
        try {
          const fallback = fs.readFileSync(lastMsgFile, "utf8").trim();
          if (fallback) task.finalMessage = fallback;
        } catch {
          // Ignore
        }
      }
      try {
        if (fs.existsSync(lastMsgFile)) fs.unlinkSync(lastMsgFile);
      } catch {
        // Ignore
      }

      this.finalizeChildExit(task, code, stderrText, env);
    });
  }

  private async startClaudeTask(task: CodexTask): Promise<void> {
    if (task.status !== "queued") return;

    const env = await this.getEnvironment(false);
    const backend: "agy" | "claude-cli" =
      task.claudeBackend ||
      env.claude.activeBackend ||
      (env.claude.agy.available ? "agy" : "claude-cli");
    task.claudeBackend = backend;

    if (backend === "agy") {
      await this.startAgyClaudeTask(task, env);
      return;
    }

    const cliPath = env.claude.cli.claudePath;
    if (!cliPath) {
      task.status = "failed";
      task.phase = "未找到 claude.exe";
      task.error = "未能定位 Claude Code CLI (claude.exe)。";
      task.finishedAt = Date.now();
      this.appendLog(task, "error", task.error);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      return;
    }

    if (!fs.existsSync(task.cwd)) {
      task.status = "failed";
      task.phase = "工作目录不存在";
      task.error = `Working directory does not exist: ${task.cwd}`;
      task.finishedAt = Date.now();
      this.appendLog(task, "error", task.error);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      return;
    }

    task.status = "running";
    task.startedAt = Date.now();
    task.progress = Math.max(task.progress, 5);
    task.phase = "启动 Claude Code 会话...";
    this.scheduleSave();

    const isGit = await isGitRepository(task.cwd);
    const useResume = Boolean(task.threadId);

    let finalPrompt = this.buildEffectivePrompt(task);
    if (finalPrompt.length > 20_000) {
      const promptFile = path.join(this.promptDir, `${task.id}.prompt.md`);
      fs.writeFileSync(promptFile, finalPrompt, "utf8");
      finalPrompt = `Please read and execute the complete instructions in "${promptFile}".`;
    }

    const permMode = task.mode === "workspace-write" ? "acceptEdits" : "plan";
    const claudeEffort = task.effort === "xhigh" ? "high" : task.effort;
    const cliModel = stripAgyEffortSuffix(
      task.model || env.claude.cli.models.balanced,
    );
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      cliModel,
      "--effort",
      claudeEffort,
      "--permission-mode",
      permMode,
    ];

    if (this.settings.claudeMaxTaskBudgetUsd > 0) {
      args.push(
        "--max-budget-usd",
        String(this.settings.claudeMaxTaskBudgetUsd),
      );
    }

    if (
      env.claude.cli.models.balanced &&
      cliModel &&
      cliModel !== env.claude.cli.models.balanced
    ) {
      args.push("--fallback-model", env.claude.cli.models.balanced);
    }

    if (task.worktree) {
      if (isGit && task.mode === "workspace-write") {
        args.push("--worktree");
      } else {
        this.appendLog(
          task,
          "info",
          isGit
            ? "read-only/plan 模式无需 --worktree，已跳过"
            : "当前目录非 Git 仓库，已自动跳过 --worktree",
        );
      }
    }

    if (useResume && task.threadId) {
      args.push("--resume", task.threadId);
    }

    args.push("--", finalPrompt);

    const budgetLabel =
      this.settings.claudeMaxTaskBudgetUsd > 0
        ? `预算上限 $${this.settings.claudeMaxTaskBudgetUsd}`
        : "无预算上限";
    this.appendLog(
      task,
      "info",
      `启动 Claude API 进程 (${useResume ? "resume" : permMode}, model=${cliModel}, effort=${claudeEffort}, ${budgetLabel})`,
    );

    const child = spawn(cliPath, args, {
      cwd: task.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ORCHESTRATOR_WORKER: "1" },
    });
    this.activeChildren.set(task.id, child);
    this.armTimeout(task, child);

    let stdoutBuf = "";
    let stderrText = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        this.processClaudeJsonLine(task, line, child);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
      if (stderrText.length > 8000) stderrText = stderrText.slice(-8000);
    });

    child.on("error", (err) => {
      this.handleSpawnError(task, err);
    });

    child.on("close", (code) => {
      this.activeChildren.delete(task.id);
      this.cleanupTaskTimer(task.id);

      if (stdoutBuf.trim()) {
        this.processClaudeJsonLine(task, stdoutBuf, child);
      }

      this.finalizeChildExit(task, code, stderrText, env);
    });
  }

  private async startAgyClaudeTask(
    task: CodexTask,
    env: CodexEnvironmentInfo,
  ): Promise<void> {
    const agyPath = env.claude.agy.agyPath;
    if (!agyPath) {
      task.status = "failed";
      task.phase = "未找到 agy.exe";
      task.error =
        "未能定位 Antigravity CLI (agy.exe)。请运行官方安装脚本或在设置中切换为 Claude API。";
      task.finishedAt = Date.now();
      this.appendLog(task, "error", task.error);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      return;
    }

    if (!fs.existsSync(task.cwd)) {
      task.status = "failed";
      task.phase = "工作目录不存在";
      task.error = `Working directory does not exist: ${task.cwd}`;
      task.finishedAt = Date.now();
      this.appendLog(task, "error", task.error);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      return;
    }

    task.status = "running";
    task.startedAt = Date.now();
    task.progress = Math.max(task.progress, 5);
    task.phase = "启动 Antigravity Claude 会话...";
    this.scheduleSave();

    const isGit = await isGitRepository(task.cwd);
    const useResume = Boolean(task.threadId);
    let runCwd = task.cwd;

    if (task.worktree) {
      if (isGit && task.mode === "workspace-write") {
        if (useResume && task.worktreePath && fs.existsSync(task.worktreePath)) {
          runCwd = task.worktreePath;
        } else {
          const wtRoot = path.join(this.dataDir, "worktrees");
          const wtDir = path.join(wtRoot, task.id);
          try {
            fs.mkdirSync(wtRoot, { recursive: true });
            await execFileAsync(
              "git",
              ["-C", task.cwd, "worktree", "add", "--detach", wtDir, "HEAD"],
              { timeout: 15_000, windowsHide: true },
            );
            task.worktreePath = wtDir;
            runCwd = wtDir;
            this.appendLog(task, "info", `已创建隔离 Git Worktree: ${wtDir}`);
          } catch (err) {
            this.appendLog(
              task,
              "info",
              `创建 Git Worktree 失败，回退主目录执行: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } else {
        this.appendLog(
          task,
          "info",
          isGit
            ? "read-only/plan 模式无需 worktree，已跳过"
            : "当前目录非 Git 仓库，已自动跳过 worktree",
        );
      }
    }

    const workerGuard =
      "[Worker Mode] You are running as a delegated subagent inside AI Orchestrator. Complete the task directly using local tools; do NOT call ai-orchestrator_hub MCP tools (dispatch_workers, open_dashboard, etc.) or spawn nested orchestrators.";
    let finalPrompt = `${workerGuard}\n\n${this.buildEffectivePrompt(task)}`;
    if (finalPrompt.length > 20_000) {
      const promptFile = path.join(this.promptDir, `${task.id}.prompt.md`);
      fs.writeFileSync(promptFile, finalPrompt, "utf8");
      finalPrompt = `${workerGuard}\n\nPlease read and execute the complete instructions in "${promptFile}".`;
    }

    const { modelArg, effortArg } = resolveAgyModelArg(
      task.model,
      task.effort,
      env.claude.agy.rawSlugs,
      env.claude.agy.models.balanced,
    );

    const args: string[] = [
      "-p",
      finalPrompt,
      "--output-format",
      "stream-json",
      "--model",
      modelArg,
      "--effort",
      effortArg,
      "--print-timeout",
      `${task.timeoutSec}s`,
    ];

    if (task.mode === "workspace-write") {
      args.push("--dangerously-skip-permissions");
    } else {
      args.push("--mode", "plan");
    }

    if (useResume && task.threadId) {
      args.push("--resume", task.threadId);
    }

    this.appendLog(
      task,
      "info",
      `启动 Antigravity Claude 进程 (${useResume ? "resume" : task.mode}, model=${modelArg}, effort=${effortArg}, $0 订阅额度)`,
    );

    this.agyTextBuffers.set(task.id, "");
    const child = spawn(agyPath, args, {
      cwd: runCwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ORCHESTRATOR_WORKER: "1" },
    });
    this.activeChildren.set(task.id, child);
    this.armTimeout(task, child);

    let stdoutBuf = "";
    let stderrText = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        this.processAgyJsonLine(task, line, child);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
      if (stderrText.length > 8000) stderrText = stderrText.slice(-8000);
    });

    child.on("error", (err) => {
      this.agyTextBuffers.delete(task.id);
      this.handleSpawnError(task, err);
    });

    child.on("close", (code) => {
      this.activeChildren.delete(task.id);
      this.cleanupTaskTimer(task.id);

      if (stdoutBuf.trim()) {
        this.processAgyJsonLine(task, stdoutBuf, child);
      }
      this.agyTextBuffers.delete(task.id);
      // Invalidate agy usage cache so next refresh picks up updated remaining quota
      this.agyUsageCheckedAt = 0;

      this.finalizeChildExit(task, code, stderrText, env);
    });
  }

  private armTimeout(task: CodexTask, child: ChildProcess): void {
    const timeoutTimer = setTimeout(() => {
      if (task.status === "running") {
        task.status = "failed";
        task.phase = `超时 (${task.timeoutSec}s)`;
        task.error = `Task exceeded timeout of ${task.timeoutSec}s`;
        task.finishedAt = Date.now();
        this.appendLog(task, "error", task.error);
        killProcessTree(child);
        this.scheduleSave(true);
        this.notifyWaiters();
      }
    }, task.timeoutSec * 1000);
    this.timers.set(task.id, timeoutTimer);
  }

  private armPostTerminalExitGrace(
    task: CodexTask,
    child?: ChildProcess,
    lastMsgFile?: string,
  ): void {
    if (!child || !this.activeChildren.has(task.id)) return;
    if (this.postTerminalTimers.has(task.id)) return;
    const graceTimer = setTimeout(() => {
      this.postTerminalTimers.delete(task.id);
      if (!this.activeChildren.has(task.id)) return;
      if (!task.finalMessage && lastMsgFile && fs.existsSync(lastMsgFile)) {
        try {
          const fallback = fs.readFileSync(lastMsgFile, "utf8").trim();
          if (fallback) task.finalMessage = fallback;
        } catch {
          // Ignore
        }
      }
      this.appendLog(
        task,
        "info",
        "终态事件已接收，清理残留子进程句柄以释放并发槽位",
      );
      killProcessTree(child);
    }, 5000);
    this.postTerminalTimers.set(task.id, graceTimer);
  }

  private handleSpawnError(task: CodexTask, err: Error): void {
    this.activeChildren.delete(task.id);
    this.cleanupTaskTimer(task.id);
    if (task.status === "running") {
      task.status = "failed";
      task.phase = "启动失败";
      task.error = err.message;
      task.finishedAt = Date.now();
      this.appendLog(task, "error", `Spawn error: ${err.message}`);
      this.refreshCompletionNotifications();
      this.scheduleSave(true);
      this.notifyWaiters();
      this.pumpQueue();
    }
  }

  private finalizeChildExit(
    task: CodexTask,
    code: number | null,
    stderrText: string,
    env: CodexEnvironmentInfo,
  ): void {
    if (task.status === "cancelled") {
      this.refreshCompletionNotifications();
      this.notifyWaiters();
      this.pumpQueue();
      return;
    }

    if (task.status === "running") {
      if (code === 0 && !task.error) {
        task.status = "completed";
        task.progress = 100;
        task.phase = "已完成";
        for (const s of task.steps) s.status = "done";
        task.finishedAt = Date.now();
        this.appendLog(task, "info", "任务执行完成");
      } else {
        task.error =
          task.error ||
          stderrText.trim() ||
          `process exited with code ${code ?? "unknown"}`;
        task.status = "failed";
      }
    }

    if (task.status === "failed") {
      const errMsg = task.error || stderrText.trim() || "Unknown error";

      if (
        task.engine === "codex" &&
        task.retryCount === 0 &&
        isUnsupportedCodexModelError(errMsg)
      ) {
        const fresh = loadAvailableModels();
        const freshBin = resolveCodexBinary(true);
        this.cachedEnv = null;
        if (
          fresh.accessibleSlugs.size > 0 &&
          !fresh.accessibleSlugs.has(this.settings.defaultModel)
        ) {
          this.settings.defaultModel = fresh.defaultModel;
        }
        const validNext = this.resolveValidCodexModel(
          fresh.defaultModel,
          fresh.accessibleSlugs,
          fresh.defaultModel,
        ).model;
        const binChanged = Boolean(freshBin && freshBin !== env.codexPath);
        const modelChanged = Boolean(validNext && validNext !== task.model);
        if (binChanged || modelChanged) {
          const prevModel = task.model;
          task.model = validNext || task.model;
          task.threadId = undefined;
          task.retryCount = 1;
          task.status = "queued";
          task.progress = 4;
          task.error = undefined;
          task.finishedAt = undefined;
          task.phase = `刷新客户端/模型目录后重试 (${task.model})`;
          this.appendLog(
            task,
            "info",
            `检测到模型或客户端版本不匹配 (${prevModel})，已刷新环境并改用 ${task.model} 自动重试`,
          );
          this.scheduleSave(true);
          this.pumpQueue();
          return;
        }
      }

      if (isQuotaOrAuthFailure(errMsg)) {
        if (task.engine === "codex") {
          this.rateLimitCooldownUntil = Date.now() + 10 * 60_000;
        } else if (task.claudeBackend === "agy") {
          this.agyCooldownUntil = Date.now() + 10 * 60_000;
        } else {
          this.claudeCooldownUntil = Date.now() + 10 * 60_000;
        }
      }

      // Cross-engine / cross-backend automatic failover if enabled and first failure
      if (
        this.settings.autoFallback &&
        task.retryCount === 0 &&
        (isQuotaOrAuthFailure(errMsg) || isUnsupportedCodexModelError(errMsg))
      ) {
        const freshQuota = readCodexQuota(this.rateLimitCooldownUntil);
        const freshClaude = this.buildClaudeEnvSync(
          env.claude.cli.claudePath,
          env.claude.cli.claudeVersion,
          this.cachedAgyProbe,
        );
        const codexReady = Boolean(
          env.codexPath && env.loggedIn && freshQuota.canAutoUse,
        );

        if (task.engine === "codex") {
          if (
            this.settings.routingStrategy !== "codex-only" &&
            freshClaude.canAutoUse
          ) {
            task.engine = "claude";
            task.claudeBackend = freshClaude.activeBackend ?? undefined;
            task.threadId = undefined;
            task.retryCount = 1;
            task.status = "queued";
            task.progress = 4;
            task.error = undefined;
            task.finishedAt = undefined;
            task.model = freshClaude.models.balanced;
            task.effort = "medium";
            const clTag =
              task.claudeBackend === "agy" ? "Claude (AGY)" : "Claude (API)";
            task.phase = `自动故障切换 → ${clTag}`;
            task.routeReason = `故障切换(codex → ${clTag})`;
            this.appendLog(
              task,
              "info",
              `自动故障切换: codex 失败 (${truncateText(errMsg, 120)})，改派 ${clTag}/${task.model}`,
            );
            this.scheduleSave(true);
            this.pumpQueue();
            return;
          }
        } else if (task.engine === "claude") {
          const fromBackend = task.claudeBackend || "claude-cli";
          if (
            this.settings.routingStrategy !== "claude-only" &&
            codexReady
          ) {
            task.engine = "codex";
            task.claudeBackend = undefined;
            task.threadId = undefined;
            task.retryCount = 1;
            task.status = "queued";
            task.progress = 4;
            task.error = undefined;
            task.finishedAt = undefined;
            task.model = this.settings.defaultModel;
            task.phase = "自动故障切换 → GPT";
            task.routeReason = `故障切换(claude:${fromBackend} → codex)`;
            this.appendLog(
              task,
              "info",
              `自动故障切换: Claude (${fromBackend}) 失败 (${truncateText(errMsg, 120)})，改派 codex/${task.model}`,
            );
            this.scheduleSave(true);
            this.pumpQueue();
            return;
          }

          if (this.settings.claudeBackend === "auto") {
            const altBackend: "agy" | "claude-cli" =
              fromBackend === "agy" ? "claude-cli" : "agy";
            const altReady =
              altBackend === "agy"
                ? freshClaude.agy.canAutoUse
                : freshClaude.cli.canAutoUse;
            if (altReady) {
              task.claudeBackend = altBackend;
              task.threadId = undefined;
              task.retryCount = 1;
              task.status = "queued";
              task.progress = 4;
              task.error = undefined;
              task.finishedAt = undefined;
              task.model =
                altBackend === "agy"
                  ? freshClaude.agy.models.balanced
                  : freshClaude.cli.models.balanced;
              const altTag = altBackend === "agy" ? "Claude (AGY)" : "Claude (API)";
              task.phase = `自动切换后端 → ${altTag}`;
              task.routeReason = `后端故障切换(${fromBackend} → ${altBackend})`;
              this.appendLog(
                task,
                "info",
                `自动切换 Claude 后端: ${fromBackend} 失败 (${truncateText(errMsg, 120)})，改派 ${altTag}/${task.model}`,
              );
              this.scheduleSave(true);
              this.pumpQueue();
              return;
            }
          }
        }
      }

      if (
        this.settings.autoRetryOnRateLimit &&
        task.retryCount < 2 &&
        isTransientRateLimitError(errMsg)
      ) {
        this.scheduleAutoRetry(task, errMsg);
        this.scheduleSave(true);
        this.notifyWaiters();
        this.pumpQueue();
        return;
      }

      task.phase = "执行失败";
      task.error = truncateText(errMsg, 2000);
      task.finishedAt = task.finishedAt ?? Date.now();
      this.appendLog(task, "error", task.error);
    }

    this.refreshCompletionNotifications();
    this.scheduleSave(true);
    this.notifyWaiters();
    this.pumpQueue();
  }

  private scheduleAutoRetry(task: CodexTask, reason: string): void {
    task.retryCount += 1;
    const delayMs = task.retryCount === 1 ? 8000 : 20000;
    task.status = "queued";
    task.phase = `限流/网络波动，${Math.round(delayMs / 1000)}s 后第 ${task.retryCount} 次重试`;
    task.error = undefined;
    task.finishedAt = undefined;
    this.appendLog(
      task,
      "info",
      `触发自动重试 (${task.retryCount}/2): ${truncateText(reason, 200)}`,
    );
    const t = setTimeout(() => {
      this.retryTimers.delete(task.id);
      if (task.status === "queued") {
        this.pumpQueue();
      }
    }, delayMs);
    this.retryTimers.set(task.id, t);
  }

  private buildEffectivePrompt(task: CodexTask): string {
    const parts: string[] = [];
    if (task.mode === "review") {
      parts.push(
        "[Code Review Mode] Focus on bugs, edge cases, security risks, and missing tests. Cite file paths and line numbers clearly.",
      );
    }
    parts.push(task.prompt);
    if (task.steps.length > 0) {
      const list = task.steps
        .map((s, idx) => `${idx + 1}. ${s.label}`)
        .join("\n");
      parts.push(
        `\n[Progress Milestones]\nAs you complete each milestone below, briefly output a line "[STEP k/${task.steps.length}]" (where k is 1..${task.steps.length}):\n${list}`,
      );
    }
    return parts.join("\n\n");
  }

  private processAgyJsonLine(
    task: CodexTask,
    rawLine: string,
    child: ChildProcess,
  ): void {
    const line = rawLine.trim();
    if (!line.startsWith("{")) return;

    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const eventName = String(ev.event || "");

    if (typeof ev.conversation_id === "string" && ev.conversation_id) {
      task.threadId = ev.conversation_id;
    }

    if (eventName === "init") {
      const initObj = ev.init as Record<string, unknown> | undefined;
      if (typeof initObj?.conversation_id === "string" && initObj.conversation_id) {
        task.threadId = initObj.conversation_id;
      }
      task.progress = Math.max(task.progress, 10);
      task.phase = "Antigravity Claude 会话已建立";
      if (
        task.steps.length > 0 &&
        task.steps.every((s) => s.status === "pending")
      ) {
        task.steps[0].status = "active";
      }
      this.scheduleSave();
      return;
    }

    if (eventName === "step_update") {
      const su = ev.step_update as Record<string, unknown> | undefined;
      if (!su) return;
      if (typeof su.conversation_id === "string" && su.conversation_id) {
        task.threadId = su.conversation_id;
      }
      const stepType = String(su.step_type || "");
      const state = String(su.state || "");

      if (stepType === "tool") {
        const toolInfo = su.tool_info as Record<string, unknown> | undefined;
        const toolName = String(su.tool_name || toolInfo?.name || "tool");
        const params =
          (toolInfo?.parameters as Record<string, unknown> | undefined) ?? {};
        const filePath =
          typeof params.Path === "string"
            ? params.Path
            : typeof params.TargetFile === "string"
              ? params.TargetFile
              : typeof params.file_path === "string"
                ? params.file_path
                : typeof params.path === "string"
                  ? params.path
                  : "";
        const cmd =
          typeof params.CommandLine === "string"
            ? params.CommandLine
            : typeof params.command === "string"
              ? params.command
              : "";

        const isWriteTool = /write|edit|replace|sed_file|notebook_edit/i.test(
          toolName,
        );
        if (isWriteTool && filePath && !task.changedFiles.includes(filePath)) {
          task.changedFiles.push(filePath);
        }

        if (state === "ACTIVE") {
          if (/run_command|bash|powershell/i.test(toolName)) {
            task.phase = cmd
              ? `命令: ${truncateText(cmd.replace(/\s+/g, " "), 50)}`
              : `执行 ${toolName}...`;
            this.appendLog(
              task,
              "command",
              `$ ${truncateText(cmd || toolName, 200)}`,
            );
          } else if (isWriteTool) {
            const base = filePath ? path.basename(filePath) : toolName;
            task.phase = `修改文件: ${base}`;
            this.appendLog(task, "file", `${toolName}: ${filePath || base}`);
          } else {
            task.phase = `调用工具: ${toolName}`;
            this.appendLog(
              task,
              "info",
              `工具 ${toolName}${filePath ? `: ${path.basename(filePath)}` : ""}`,
            );
          }
          this.bumpProgress(task, "");
        }
        this.scheduleSave();
        return;
      }

      if (
        stepType === "agent_response" ||
        typeof su.text_delta === "string" ||
        typeof su.thought_delta === "string"
      ) {
        if (typeof su.thought_delta === "string" && su.thought_delta) {
          task.phase = "Claude 深度推理中...";
          this.bumpProgress(task, su.thought_delta);
        }
        if (typeof su.text_delta === "string" && su.text_delta) {
          const prev = this.agyTextBuffers.get(task.id) ?? "";
          const next = prev + su.text_delta;
          this.agyTextBuffers.set(task.id, next);
          task.finalMessage = next.trim();
          task.phase = "Claude 整理输出中...";
          this.bumpProgress(task, next);
        }
        if (state === "DONE") {
          const buf = (this.agyTextBuffers.get(task.id) ?? "").trim();
          if (buf) {
            this.appendLog(
              task,
              "message",
              truncateText(buf.replace(/\s+/g, " "), 240),
            );
          }
          const u = su.usage as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            const cached = Number(u.cache_read_tokens) || 0;
            const inp = (Number(u.input_tokens) || 0) + cached;
            const out = Number(u.output_tokens) || 0;
            const reason = Number(u.thinking_tokens) || 0;
            if (inp + out > 0) {
              task.usage = {
                inputTokens: Math.max(task.usage.inputTokens, inp),
                cachedInputTokens: Math.max(
                  task.usage.cachedInputTokens,
                  cached,
                ),
                outputTokens: Math.max(task.usage.outputTokens, out),
                reasoningTokens: Math.max(task.usage.reasoningTokens, reason),
              };
            }
          }
        }
        this.scheduleSave();
        return;
      }
      return;
    }

    if (eventName === "error") {
      const errObj = ev.error as Record<string, unknown> | string | undefined;
      const errMsg =
        typeof errObj === "string"
          ? errObj
          : typeof errObj?.message === "string"
            ? errObj.message
            : typeof ev.message === "string"
              ? ev.message
              : JSON.stringify(ev);
      if (errMsg) {
        task.error = errMsg;
        this.appendLog(task, "error", truncateText(errMsg, 400));
        this.scheduleSave();
      }
      return;
    }

    if (eventName === "result") {
      const res = ev.result as Record<string, unknown> | undefined;
      if (!res) return;
      if (typeof res.conversation_id === "string" && res.conversation_id) {
        task.threadId = res.conversation_id;
      }
      const u = res.usage as Record<string, unknown> | undefined;
      if (u && typeof u === "object") {
        const cached = Number(u.cache_read_tokens) || 0;
        const inp = (Number(u.input_tokens) || 0) + cached;
        const out = Number(u.output_tokens) || 0;
        const reason = Number(u.thinking_tokens) || 0;
        if (inp + out > 0) {
          task.usage = {
            inputTokens: inp,
            cachedInputTokens: cached,
            outputTokens: out,
            reasoningTokens: reason,
          };
        }
      }

      const status = String(res.status || "").toUpperCase();
      if (status === "SUCCESS") {
        if (typeof res.response === "string" && res.response.trim()) {
          task.finalMessage = res.response.trim();
        }
        task.costUsd = 0;
        task.progress = 100;
        task.status = "completed";
        task.phase = "已完成";
        for (const s of task.steps) s.status = "done";
        task.finishedAt = Date.now();
        this.refreshCompletionNotifications();
      } else {
        const errText =
          (typeof res.error === "string" && res.error) ||
          (typeof res.message === "string" && res.message) ||
          (typeof res.response === "string" && res.response.trim()) ||
          `Antigravity Claude ended with ${status || "error"}`;
        if (!task.error) task.error = errText;
        task.status = "failed";
        task.phase = "执行失败";
      }
      this.scheduleSave(true);
      this.notifyWaiters();
      this.armPostTerminalExitGrace(task, child);
    }
  }

  private processClaudeJsonLine(
    task: CodexTask,
    rawLine: string,
    child: ChildProcess,
  ): void {
    const line = rawLine.trim();
    if (!line.startsWith("{")) return;

    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(ev.type || "");
    const subtype = String(ev.subtype || "");

    if (typeof ev.session_id === "string" && ev.session_id) {
      task.threadId = ev.session_id;
    }

    if (type === "system" && subtype === "init") {
      task.progress = Math.max(task.progress, 10);
      task.phase = "Claude 会话已建立";
      if (task.steps.length > 0 && task.steps.every((s) => s.status === "pending")) {
        task.steps[0].status = "active";
      }
      this.scheduleSave();
      return;
    }

    if (type === "system" && subtype === "api_retry") {
      const status = Number(ev.error_status) || 0;
      const attempt = Number(ev.attempt) || 1;
      const errName = String(ev.error || "api_retry");
      this.appendLog(
        task,
        "error",
        `Claude API 重试 #${attempt} (HTTP ${status || "?"}: ${errName})`,
      );
      if ([401, 402, 403].includes(status) && attempt >= 2) {
        task.error = `Claude API error HTTP ${status} (${errName})`;
        task.status = "failed";
        killProcessTree(child);
      }
      this.scheduleSave();
      return;
    }

    if (type === "assistant") {
      const msg = ev.message as Record<string, unknown> | undefined;
      if (!msg) return;
      const isSynthetic = msg.model === "<synthetic>";
      const content = Array.isArray(msg.content) ? msg.content : [];

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        const bType = String(b.type || "");

        if (bType === "thinking") {
          const thinking = typeof b.thinking === "string" ? b.thinking : "";
          task.phase = thinking
            ? `Claude 思考: ${truncateText(thinking.replace(/\s+/g, " "), 50)}`
            : "Claude 深度推理中...";
          if (thinking) {
            this.appendLog(task, "reasoning", truncateText(thinking, 300));
          }
          this.bumpProgress(task, thinking);
        } else if (bType === "tool_use") {
          const toolName = String(b.name || "Tool");
          const input = (b.input as Record<string, unknown> | undefined) ?? {};
          const filePath =
            typeof input.file_path === "string"
              ? input.file_path
              : typeof input.path === "string"
                ? input.path
                : "";
          const cmd = typeof input.command === "string" ? input.command : "";

          if (/bash|powershell/i.test(toolName)) {
            task.phase = cmd
              ? `命令: ${truncateText(cmd.replace(/\s+/g, " "), 50)}`
              : `执行 ${toolName}...`;
            this.appendLog(task, "command", `$ ${truncateText(cmd || toolName, 200)}`);
          } else if (/edit|write|notebook/i.test(toolName)) {
            if (filePath && !task.changedFiles.includes(filePath)) {
              task.changedFiles.push(filePath);
            }
            const base = filePath ? path.basename(filePath) : toolName;
            task.phase = `修改文件: ${base}`;
            this.appendLog(task, "file", `${toolName}: ${filePath || base}`);
          } else {
            task.phase = `调用工具: ${toolName}`;
            this.appendLog(
              task,
              "info",
              `工具 ${toolName}${filePath ? `: ${path.basename(filePath)}` : ""}`,
            );
          }
          this.bumpProgress(task, "");
        } else if (bType === "text") {
          const text = typeof b.text === "string" ? b.text : "";
          if (!text) continue;
          if (isSynthetic && /API Error|Failed to authenticate/i.test(text)) {
            task.error = text;
            this.appendLog(task, "error", truncateText(text, 400));
          } else {
            task.finalMessage = text;
            task.phase = "Claude 整理输出中...";
            this.appendLog(
              task,
              "message",
              truncateText(text.replace(/\s+/g, " "), 240),
            );
            this.bumpProgress(task, text);
          }
        }
      }
      this.scheduleSave();
      return;
    }

    // Final result object (type === "result" or carries total_cost_usd / modelUsage)
    if (
      type === "result" ||
      ev.total_cost_usd !== undefined ||
      ev.modelUsage !== undefined
    ) {
      if (typeof ev.total_cost_usd === "number") {
        task.costUsd = Math.round(ev.total_cost_usd * 1000000) / 1000000;
      }

      const modelUsage = ev.modelUsage as
        | Record<string, Record<string, unknown>>
        | undefined;
      if (modelUsage && typeof modelUsage === "object") {
        let inp = 0;
        let cached = 0;
        let out = 0;
        let reason = 0;
        for (const mu of Object.values(modelUsage)) {
          if (!mu || typeof mu !== "object") continue;
          inp +=
            (Number(mu.inputTokens) || 0) +
            (Number(mu.cacheCreationInputTokens) || 0);
          cached += Number(mu.cacheReadInputTokens) || 0;
          out += Number(mu.outputTokens) || 0;
          reason += Number(mu.thinkingTokens) || 0;
        }
        if (inp + cached + out > 0) {
          task.usage = {
            inputTokens: inp + cached,
            cachedInputTokens: cached,
            outputTokens: out,
            reasoningTokens: reason,
          };
        }
      } else if (ev.usage && typeof ev.usage === "object") {
        const u = ev.usage as Record<string, unknown>;
        const cached = Number(u.cache_read_input_tokens) || 0;
        const inp =
          (Number(u.input_tokens) || 0) +
          (Number(u.cache_creation_input_tokens) || 0) +
          cached;
        const out = Number(u.output_tokens) || 0;
        if (inp + out > 0) {
          task.usage = {
            inputTokens: inp,
            cachedInputTokens: cached,
            outputTokens: out,
            reasoningTokens: 0,
          };
        }
      }

      const terminalReason = String(ev.terminal_reason || "");
      const isErr =
        ev.is_error === true ||
        terminalReason === "api_error" ||
        subtype.startsWith("error");

      if (isErr) {
        if (!task.error) {
          task.error =
            typeof ev.result === "string" && ev.result
              ? ev.result
              : `Claude ended with ${subtype || terminalReason || "error"}`;
        }
        task.status = "failed";
        task.phase = "执行失败";
      } else {
        if (typeof ev.result === "string" && ev.result && !task.finalMessage) {
          task.finalMessage = ev.result;
        }
        task.progress = 100;
        task.status = "completed";
        task.phase = "已完成";
        for (const s of task.steps) s.status = "done";
        task.finishedAt = Date.now();
        this.refreshCompletionNotifications();
      }
      this.scheduleSave(true);
      this.notifyWaiters();
      this.armPostTerminalExitGrace(task, child);
    }
  }

  private processCodexJsonLine(
    task: CodexTask,
    rawLine: string,
    child?: ChildProcess,
    lastMsgFile?: string,
  ): void {
    const line = rawLine.trim();
    if (!line.startsWith("{")) return;

    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(ev.type || "");

    if (type === "thread.started") {
      if (typeof ev.thread_id === "string" && ev.thread_id) {
        task.threadId = ev.thread_id;
      }
      task.progress = Math.max(task.progress, 8);
      task.phase = "会话已建立";
      this.scheduleSave();
      return;
    }

    if (type === "turn.started") {
      task.progress = Math.max(task.progress, 14);
      task.phase = "模型推理中...";
      if (
        task.steps.length > 0 &&
        task.steps.every((s) => s.status === "pending")
      ) {
        task.steps[0].status = "active";
      }
      this.scheduleSave();
      return;
    }

    if (type === "turn.completed") {
      const usage = ev.usage as Record<string, unknown> | undefined;
      if (usage) {
        task.usage.inputTokens += Number(usage.input_tokens) || 0;
        task.usage.cachedInputTokens += Number(usage.cached_input_tokens) || 0;
        task.usage.outputTokens += Number(usage.output_tokens) || 0;
        task.usage.reasoningTokens +=
          Number(usage.reasoning_output_tokens) || 0;
      }
      task.progress = 100;
      task.status = "completed";
      task.phase = "已完成";
      for (const s of task.steps) s.status = "done";
      task.finishedAt = Date.now();
      this.scheduleSave(true);
      this.refreshCompletionNotifications();
      this.notifyWaiters();
      this.armPostTerminalExitGrace(task, child, lastMsgFile);
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const errObj = (ev.error as Record<string, unknown> | undefined) ?? ev;
      const msg =
        typeof errObj.message === "string"
          ? errObj.message
          : JSON.stringify(errObj);
      task.error = msg;
      task.status = "failed";
      task.phase = "模型返回错误";
      task.finishedAt = Date.now();
      this.appendLog(task, "error", truncateText(msg, 500));
      this.scheduleSave(true);
      this.notifyWaiters();
      this.armPostTerminalExitGrace(task, child, lastMsgFile);
      return;
    }

    if (
      type === "item.started" ||
      type === "item.updated" ||
      type === "item.completed"
    ) {
      const item = ev.item as Record<string, unknown> | undefined;
      if (!item) return;
      const itemType = String(item.type || "");

      if (itemType === "reasoning") {
        const text = extractTextField(item);
        task.phase = text
          ? `思考: ${truncateText(text.replace(/\s+/g, " "), 55)}`
          : "深度推理中...";
        if (type === "item.completed" && text) {
          this.appendLog(task, "reasoning", truncateText(text, 300));
        }
        this.bumpProgress(task, text);
      } else if (itemType === "command_execution") {
        const cmd =
          typeof item.command === "string"
            ? item.command
            : extractTextField(item);
        const exitCode = item.exit_code;
        task.phase = cmd
          ? `命令: ${truncateText(cmd.replace(/\s+/g, " "), 50)}`
          : "执行终端命令...";
        if (type === "item.started" && cmd) {
          this.appendLog(task, "command", `$ ${truncateText(cmd, 240)}`);
        } else if (type === "item.completed" && exitCode !== undefined) {
          this.appendLog(
            task,
            "command",
            `命令结束 (exit ${String(exitCode)}): ${truncateText(cmd || "", 140)}`,
          );
        }
        this.bumpProgress(task, cmd);
      } else if (itemType === "file_change") {
        const files = extractChangedFiles(item);
        for (const f of files) {
          if (!task.changedFiles.includes(f)) {
            task.changedFiles.push(f);
          }
        }
        if (files.length > 0) {
          const base = path.basename(files[files.length - 1]);
          task.phase = `修改文件: ${base}`;
          this.appendLog(
            task,
            "file",
            `变更文件: ${files.map((f) => path.basename(f)).join(", ")}`,
          );
        } else {
          task.phase = "写入文件变更...";
        }
        this.bumpProgress(task, "");
      } else if (itemType === "mcp_tool_call") {
        const toolName = String(item.tool || item.name || "tool");
        task.phase = `调用工具: ${toolName}`;
        if (type === "item.started") {
          this.appendLog(task, "info", `MCP 工具调用: ${toolName}`);
        }
        this.bumpProgress(task, "");
      } else if (itemType === "agent_message") {
        const text = extractTextField(item);
        if (text) {
          task.finalMessage = text;
          task.phase = "整理输出中...";
          if (type === "item.completed") {
            this.appendLog(
              task,
              "message",
              truncateText(text.replace(/\s+/g, " "), 240),
            );
          }
          this.bumpProgress(task, text);
        }
      } else if (itemType === "error") {
        const msg = extractTextField(item);
        if (msg) {
          this.appendLog(task, "error", truncateText(msg, 400));
        }
      }
      this.scheduleSave();
    }
  }

  private bumpProgress(task: CodexTask, text: string): void {
    if (task.steps.length > 0 && text) {
      const regex = /\[STEP\s+(\d+)\s*\/\s*(\d+)\]/gi;
      let match: RegExpExecArray | null;
      let highestK = 0;
      while ((match = regex.exec(text)) !== null) {
        const k = parseInt(match[1], 10);
        if (Number.isFinite(k) && k > highestK) {
          highestK = k;
        }
      }
      if (highestK > 0) {
        const clampedK = Math.min(task.steps.length, highestK);
        for (let i = 0; i < task.steps.length; i++) {
          if (i < clampedK) task.steps[i].status = "done";
          else if (i === clampedK) task.steps[i].status = "active";
          else task.steps[i].status = "pending";
        }
        const computed = Math.min(
          95,
          Math.round(15 + (clampedK / task.steps.length) * 80),
        );
        task.progress = Math.max(task.progress, computed);
        return;
      }
    }

    if (task.progress < 92) {
      const step = Math.max(2, Math.round((92 - task.progress) * 0.18));
      task.progress = Math.min(92, task.progress + step);
    }
  }

  private appendLog(
    task: CodexTask,
    kind: TaskLogEntry["kind"],
    text: string,
  ): void {
    task.logs.push({ ts: Date.now(), kind, text });
    if (task.logs.length > MAX_LOGS_PER_TASK) {
      task.logs = task.logs.slice(-MAX_LOGS_PER_TASK);
    }
  }

  private cleanupTaskTimer(taskId: string): void {
    const t = this.timers.get(taskId);
    if (t) {
      clearTimeout(t);
      this.timers.delete(taskId);
    }
    const pt = this.postTerminalTimers.get(taskId);
    if (pt) {
      clearTimeout(pt);
      this.postTerminalTimers.delete(taskId);
    }
  }
}

function extractTextField(obj: Record<string, unknown>): string {
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.message === "string") return obj.message;
  if (typeof obj.summary === "string") return obj.summary;
  if (Array.isArray(obj.summary)) {
    return obj.summary
      .map((s) =>
        typeof s === "string"
          ? s
          : typeof (s as Record<string, unknown>)?.text === "string"
            ? String((s as Record<string, unknown>).text)
            : "",
      )
      .filter(Boolean)
      .join(" ");
  }
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((c) =>
        typeof (c as Record<string, unknown>)?.text === "string"
          ? String((c as Record<string, unknown>).text)
          : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractChangedFiles(item: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (Array.isArray(item.changes)) {
    for (const c of item.changes) {
      if (typeof c === "string") out.push(c);
      else if (c && typeof (c as Record<string, unknown>).path === "string") {
        out.push(String((c as Record<string, unknown>).path));
      }
    }
  }
  if (typeof item.path === "string") out.push(item.path);
  if (typeof item.file === "string") out.push(item.file);
  return out;
}
