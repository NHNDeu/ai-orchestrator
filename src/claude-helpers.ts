import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ClaudeBackend = "auto" | "agy" | "claude-cli";

export interface ModelInfo {
  slug: string;
  displayName: string;
  defaultEffort: string;
  supportedEfforts: string[];
  engine?: "codex" | "claude";
}

export interface AgyQuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  windowMinutes: number;
  resetsAt: number | null;
  resetPassed: boolean;
}

export type AgyQuotaHealth =
  | "abundant"
  | "moderate"
  | "low"
  | "exhausted"
  | "unknown";

export interface AgyQuotaInfo {
  available: boolean;
  primary: AgyQuotaWindow | null;
  secondary: AgyQuotaWindow | null;
  effectiveRemainingPct: number | null;
  health: AgyQuotaHealth;
  canAutoUse: boolean;
  sampledAt: number | null;
  cooldownUntil: number | null;
  summary: string;
}

export interface AgyClaudeProbe {
  agyPath: string | null;
  agyVersion: string | null;
  rawSlugs: string[];
  quota: AgyQuotaInfo;
  checkedAt: number;
}

export interface AgyClaudeEnvironmentInfo {
  agyPath: string | null;
  agyVersion: string | null;
  available: boolean;
  canAutoUse: boolean;
  models: {
    fast: string;
    balanced: string;
    deep: string;
  };
  availableModels: ModelInfo[];
  rawSlugs: string[];
  quota: AgyQuotaInfo;
  cooldownUntil: number | null;
  summary: string;
}

export interface ClaudeCliEnvironmentInfo {
  claudePath: string | null;
  claudeVersion: string | null;
  configured: boolean;
  baseUrl: string | null;
  models: {
    fast: string;
    balanced: string;
    deep: string;
  };
  availableModels: ModelInfo[];
  canAutoUse: boolean;
  cooldownUntil: number | null;
  summary: string;
}

export interface ClaudeEnvironmentInfo {
  claudePath: string | null;
  claudeVersion: string | null;
  configured: boolean;
  baseUrl: string | null;
  models: {
    fast: string;
    balanced: string;
    deep: string;
  };
  availableModels: ModelInfo[];
  dailyCostUsd: number;
  dailyBudgetUsd: number;
  maxTaskBudgetUsd: number;
  cooldownUntil: number | null;
  canAutoUse: boolean;
  summary: string;
  backendSetting: ClaudeBackend;
  activeBackend: "agy" | "claude-cli" | null;
  agy: AgyClaudeEnvironmentInfo;
  cli: ClaudeCliEnvironmentInfo;
}

export interface ClaudeSettingsSnapshot {
  configured: boolean;
  baseUrl: string | null;
  fastModel: string;
  balancedModel: string;
  deepModel: string;
  availableModels: ModelInfo[];
}

export function claudeHomeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

export function resolveAgyBinary(): string | null {
  if (process.env.AGY_CLI_PATH !== undefined) {
    const explicit = process.env.AGY_CLI_PATH.trim();
    return explicit && fs.existsSync(explicit) ? explicit : null;
  }

  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const winDefault = path.join(localAppData, "agy", "bin", "agy.exe");
    if (fs.existsSync(winDefault)) {
      return winDefault;
    }
  } else {
    for (const candidate of [
      path.join(os.homedir(), ".local", "bin", "agy"),
      "/usr/local/bin/agy",
    ]) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === "win32"
      ? ["agy.exe", "agy.cmd", "agy"]
      : ["agy"]) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }

  return null;
}

export function resolveClaudeBinary(): string | null {
  if (process.env.CLAUDE_CLI_PATH !== undefined) {
    const explicit = process.env.CLAUDE_CLI_PATH.trim();
    return explicit && fs.existsSync(explicit) ? explicit : null;
  }

  const appData =
    process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const npmNativeExe = path.join(
    appData,
    "npm",
    "node_modules",
    "@anthropic-ai",
    "claude-code",
    "bin",
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  if (fs.existsSync(npmNativeExe)) {
    return npmNativeExe;
  }

  const localExe = path.join(
    os.homedir(),
    ".local",
    "bin",
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  if (fs.existsSync(localExe)) {
    return localExe;
  }

  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === "win32"
      ? ["claude.exe", "claude.cmd", "claude"]
      : ["claude"]) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }

  return null;
}

export function stripAgyEffortSuffix(model: string): string {
  return model.replace(/-(low|medium|high|xhigh|max)$/i, "");
}

export function parseAgyClaudeModels(stdout: string): {
  rawSlugs: string[];
  fast: string;
  balanced: string;
  deep: string;
  availableModels: ModelInfo[];
} {
  const rawSlugs: string[] = [];
  const rawSeen = new Set<string>();
  const baseFamilies: string[] = [];
  const baseSeen = new Set<string>();

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes("\t")) continue;
    const slug = trimmed.split("\t")[0].trim();
    if (!slug || !/^claude-/i.test(slug)) continue;
    if (!rawSeen.has(slug)) {
      rawSeen.add(slug);
      rawSlugs.push(slug);
    }
    const base = stripAgyEffortSuffix(slug);
    if (base && !baseSeen.has(base)) {
      baseSeen.add(base);
      baseFamilies.push(base);
    }
  }

  const sonnetBase = baseFamilies.find((b) => /sonnet/i.test(b));
  const opusBase = baseFamilies.find((b) => /opus/i.test(b));
  const haikuBase = baseFamilies.find((b) => /haiku/i.test(b));

  const balanced = sonnetBase || baseFamilies[0] || "claude-sonnet-5-5";
  const deep = opusBase || balanced;
  const fast = haikuBase || balanced;

  const seen = new Set<string>();
  const availableModels: ModelInfo[] = [];
  for (const [slug, label, defEffort] of [
    [balanced, `${balanced} (均衡)`, "medium"],
    [deep, `${deep} (深度)`, "high"],
    ...(fast !== balanced
      ? [[fast, `${fast} (轻量)`, "low"] as const]
      : []),
  ]) {
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    availableModels.push({
      slug,
      displayName: label,
      defaultEffort: defEffort,
      supportedEfforts: ["low", "medium", "high"],
      engine: "claude",
    });
  }

  return { rawSlugs, fast, balanced, deep, availableModels };
}

export function resolveAgyModelArg(
  requestedModel: string | undefined,
  effort: string,
  rawSlugs: string[],
  fallbackBase: string,
): { modelArg: string; effortArg: string } {
  const effortArg =
    effort === "low" || effort === "medium" || effort === "high"
      ? effort
      : effort === "xhigh" || effort === "max"
        ? "high"
        : "medium";

  const slugSet = new Set(rawSlugs);
  if (requestedModel && slugSet.has(requestedModel)) {
    return { modelArg: requestedModel, effortArg };
  }

  const base = stripAgyEffortSuffix(requestedModel || fallbackBase);
  const candidate = `${base}-${effortArg}`;
  if (slugSet.has(candidate)) {
    return { modelArg: candidate, effortArg };
  }

  const mediumCandidate = `${base}-medium`;
  if (slugSet.has(mediumCandidate)) {
    return { modelArg: mediumCandidate, effortArg };
  }

  return { modelArg: requestedModel || fallbackBase, effortArg };
}

function formatAgyResetShort(
  resetsAt: number | null,
  includeDate = false,
): string {
  if (!resetsAt) return "满额";
  const d = new Date(resetsAt * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (!includeDate) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${mo}-${day} ${hh}:${mm}`;
}

export function emptyAgyQuota(cooldownUntil: number | null = null): AgyQuotaInfo {
  const nowMs = Date.now();
  const activeCooldown =
    cooldownUntil && cooldownUntil > nowMs ? cooldownUntil : null;
  return {
    available: false,
    primary: null,
    secondary: null,
    effectiveRemainingPct: null,
    health: activeCooldown ? "exhausted" : "unknown",
    canAutoUse: !activeCooldown,
    sampledAt: null,
    cooldownUntil: activeCooldown,
    summary: activeCooldown
      ? `限流冷却中 (至 ${formatAgyResetShort(Math.ceil(activeCooldown / 1000))})`
      : "未获取 Antigravity 配额",
  };
}

export function parseAgyClaudeUsage(
  stdout: string,
  cooldownUntil: number | null = null,
): AgyQuotaInfo {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const activeCooldown =
    cooldownUntil && cooldownUntil > nowMs ? cooldownUntil : null;

  let primary: AgyQuotaWindow | null = null;
  let secondary: AgyQuotaWindow | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes("\t")) continue;
    const cols = trimmed.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const [bucket, windowLabel, pctRaw, resetRaw] = cols;
    if (!/claude/i.test(bucket)) continue;

    const pctMatch = pctRaw.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const rawRemaining = Math.min(100, Math.max(0, Number(pctMatch[1])));
    if (!Number.isFinite(rawRemaining)) continue;

    let resetsAt: number | null = null;
    if (resetRaw) {
      const parsedMs = Date.parse(resetRaw);
      if (Number.isFinite(parsedMs)) {
        const parsedSec = Math.floor(parsedMs / 1000);
        // 1970-01-01T00:00:00Z (epoch 0) is returned when 5h window is unused (100% remaining)
        if (parsedSec > 86400) {
          resetsAt = parsedSec;
        }
      }
    }

    const resetPassed = resetsAt !== null && nowSec >= resetsAt;
    const remainingPercent = resetPassed
      ? 100
      : Math.round(rawRemaining * 10) / 10;
    const usedPercent = Math.round((100 - remainingPercent) * 10) / 10;

    if (/five\s*hour|5\s*h/i.test(windowLabel)) {
      primary = {
        usedPercent,
        remainingPercent,
        windowMinutes: 300,
        resetsAt,
        resetPassed,
      };
    } else if (/week|7\s*d/i.test(windowLabel)) {
      secondary = {
        usedPercent,
        remainingPercent,
        windowMinutes: 10080,
        resetsAt,
        resetPassed,
      };
    }
  }

  if (!primary && !secondary) {
    return emptyAgyQuota(activeCooldown);
  }

  const candidates: number[] = [];
  if (primary) candidates.push(primary.remainingPercent);
  if (secondary) candidates.push(secondary.remainingPercent);
  const effectiveRemainingPct =
    candidates.length > 0 ? Math.min(...candidates) : null;

  let health: AgyQuotaHealth = "unknown";
  let canAutoUse = true;

  if (activeCooldown) {
    health = "exhausted";
    canAutoUse = false;
  } else if (effectiveRemainingPct !== null && effectiveRemainingPct < 5) {
    health = "exhausted";
    canAutoUse = false;
  } else if (effectiveRemainingPct !== null && effectiveRemainingPct >= 50) {
    health = "abundant";
    canAutoUse = true;
  } else if (effectiveRemainingPct !== null && effectiveRemainingPct >= 20) {
    health = "moderate";
    canAutoUse = true;
  } else if (effectiveRemainingPct !== null) {
    health = "low";
    canAutoUse = true;
  }

  const pText = primary
    ? primary.resetsAt
      ? `5h剩余 ${primary.remainingPercent}% (重置 ${formatAgyResetShort(primary.resetsAt)})`
      : `5h剩余 ${primary.remainingPercent}%`
    : "5h未知";
  const sText = secondary
    ? secondary.resetsAt
      ? `7天剩余 ${secondary.remainingPercent}% (重置 ${formatAgyResetShort(secondary.resetsAt, true)})`
      : `7天剩余 ${secondary.remainingPercent}%`
    : "7天未知";

  const summary = activeCooldown
    ? `限流冷却中 (至 ${formatAgyResetShort(Math.ceil(activeCooldown / 1000))}) | ${pText} | ${sText}`
    : `${pText} | ${sText}`;

  return {
    available: true,
    primary,
    secondary,
    effectiveRemainingPct,
    health,
    canAutoUse,
    sampledAt: nowMs,
    cooldownUntil: activeCooldown,
    summary,
  };
}

export function applyAgyQuotaCooldown(
  quota: AgyQuotaInfo,
  cooldownUntil: number | null,
): AgyQuotaInfo {
  const nowMs = Date.now();
  const activeCooldown =
    cooldownUntil && cooldownUntil > nowMs ? cooldownUntil : null;
  if (!activeCooldown) {
    if (!quota.cooldownUntil) return quota;
    const eff = quota.effectiveRemainingPct;
    const health: AgyQuotaHealth =
      eff === null
        ? "unknown"
        : eff < 5
          ? "exhausted"
          : eff >= 50
            ? "abundant"
            : eff >= 20
              ? "moderate"
              : "low";
    return {
      ...quota,
      cooldownUntil: null,
      health,
      canAutoUse: health !== "exhausted",
    };
  }
  return {
    ...quota,
    cooldownUntil: activeCooldown,
    health: "exhausted",
    canAutoUse: false,
    summary: `限流冷却中 (至 ${formatAgyResetShort(Math.ceil(activeCooldown / 1000))})`,
  };
}

export function loadClaudeConfig(): ClaudeSettingsSnapshot {
  const settingsPath = path.join(claudeHomeDir(), "settings.json");
  const credentialsPath = path.join(claudeHomeDir(), ".credentials.json");
  let baseUrl: string | null = process.env.ANTHROPIC_BASE_URL || null;
  let hasToken = Boolean(
    process.env.ANTHROPIC_AUTH_TOKEN ||
      process.env.ANTHROPIC_API_KEY ||
      fs.existsSync(credentialsPath),
  );
  let haikuRaw = process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL || "";
  let sonnetRaw = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL || "";
  let opusRaw =
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL ||
    process.env.ANTHROPIC_MODEL ||
    "";

  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        env?: Record<string, string>;
      };
      const env = parsed.env ?? {};
      if (env.ANTHROPIC_BASE_URL) baseUrl = env.ANTHROPIC_BASE_URL;
      if (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY) hasToken = true;
      if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) {
        haikuRaw = env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
      }
      if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) {
        sonnetRaw = env.ANTHROPIC_DEFAULT_SONNET_MODEL;
      }
      if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) {
        opusRaw = env.ANTHROPIC_DEFAULT_OPUS_MODEL;
      } else if (env.ANTHROPIC_MODEL && !opusRaw) {
        opusRaw = env.ANTHROPIC_MODEL;
      }
    } catch {
      // Ignore corrupt settings.json
    }
  }

  const balancedModel = sonnetRaw || "claude-sonnet-5-5";
  const deepModel = opusRaw || "claude-opus-5-5";
  // claude-fable-5-1 is disabled on some relays (HTTP 403); default fast to balancedModel
  const fastModel =
    haikuRaw && haikuRaw !== "claude-fable-5-1" ? haikuRaw : balancedModel;

  const seen = new Set<string>();
  const availableModels: ModelInfo[] = [];
  for (const [slug, label, defEffort] of [
    [balancedModel, `${balancedModel} (均衡)`, "medium"],
    [deepModel, `${deepModel} (深度)`, "high"],
    ...(fastModel !== balancedModel
      ? [[fastModel, `${fastModel} (轻量)`, "low"] as const]
      : []),
  ]) {
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    availableModels.push({
      slug,
      displayName: label,
      defaultEffort: defEffort,
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      engine: "claude",
    });
  }

  return {
    configured: hasToken || Boolean(baseUrl),
    baseUrl,
    fastModel,
    balancedModel,
    deepModel,
    availableModels,
  };
}

export function isTodayLocal(ts?: number): boolean {
  if (!ts) return false;
  const d = new Date(ts);
  const now = new Date();
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}
