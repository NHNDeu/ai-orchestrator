import fs from "node:fs";
import path from "node:path";

export type PushChannel = "bark" | "webhook";
export type BarkLevel = "active" | "timeSensitive" | "passive" | "critical";
export type PushEventKind =
  | "task_completed"
  | "task_error"
  | "ask_question"
  | "test";

export interface PushNotifyConfig {
  enabled: boolean;
  channel: PushChannel;
  barkTarget: string;
  barkServerUrl: string;
  barkLevel: BarkLevel;
  barkSound: string;
  barkGroup: string;
  barkIcon: string;
  webhookUrl: string;
  webhookAuthHeader: string;
  minDurationSec: number;
  notifyOnError: boolean;
  notifyOnAskQuestion: boolean;
  cooldownSec: number;
}

export interface PushDeliveryStatus {
  sentAt: number;
  event: PushEventKind;
  channel: PushChannel;
  title: string;
  ok: boolean;
  statusCode?: number;
  message: string;
  elapsedMs: number;
}

export interface PushSnapshot {
  config: PushNotifyConfig;
  configured: boolean;
  status: PushDeliveryStatus | null;
}

export interface PushPayload {
  event: PushEventKind;
  title: string;
  subtitle?: string;
  body: string;
  project?: string;
  elapsedSec?: number;
  terminationReason?: string;
  conversationId?: string;
  timestamp: number;
}

export interface PushSendResult {
  ok: boolean;
  channel: PushChannel;
  statusCode?: number;
  message: string;
  elapsedMs: number;
}

export interface ParsedBarkEndpoint {
  endpoint: string;
  deviceKey: string;
}

const CONFIG_FILENAME = "push-notify.json";
const STATUS_FILENAME = "push-status.json";

export const DEFAULT_PUSH_CONFIG: PushNotifyConfig = {
  enabled: false,
  channel: "bark",
  barkTarget: "",
  barkServerUrl: "https://api.day.app",
  barkLevel: "timeSensitive",
  barkSound: "",
  barkGroup: "Antigravity",
  barkIcon: "",
  webhookUrl: "",
  webhookAuthHeader: "",
  minDurationSec: 15,
  notifyOnError: true,
  notifyOnAskQuestion: true,
  cooldownSec: 5,
};

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function asString(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

export function normalizePushConfig(
  raw?: Partial<PushNotifyConfig> | null,
): PushNotifyConfig {
  const src = raw ?? {};
  const channel: PushChannel =
    src.channel === "webhook" || src.channel === "bark"
      ? src.channel
      : DEFAULT_PUSH_CONFIG.channel;
  const barkLevel: BarkLevel =
    src.barkLevel === "active" ||
    src.barkLevel === "timeSensitive" ||
    src.barkLevel === "passive" ||
    src.barkLevel === "critical"
      ? src.barkLevel
      : DEFAULT_PUSH_CONFIG.barkLevel;
  const rawServer = asString(src.barkServerUrl, DEFAULT_PUSH_CONFIG.barkServerUrl).trim();
  const rawGroup = asString(src.barkGroup, DEFAULT_PUSH_CONFIG.barkGroup).trim();

  return {
    enabled:
      src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_PUSH_CONFIG.enabled,
    channel,
    barkTarget: asString(src.barkTarget, DEFAULT_PUSH_CONFIG.barkTarget).trim(),
    barkServerUrl: rawServer || DEFAULT_PUSH_CONFIG.barkServerUrl,
    barkLevel,
    barkSound: asString(src.barkSound, DEFAULT_PUSH_CONFIG.barkSound).trim(),
    barkGroup: rawGroup || DEFAULT_PUSH_CONFIG.barkGroup,
    barkIcon: asString(src.barkIcon, DEFAULT_PUSH_CONFIG.barkIcon).trim(),
    webhookUrl: asString(src.webhookUrl, DEFAULT_PUSH_CONFIG.webhookUrl).trim(),
    webhookAuthHeader: asString(
      src.webhookAuthHeader,
      DEFAULT_PUSH_CONFIG.webhookAuthHeader,
    ).trim(),
    minDurationSec: clampInt(
      src.minDurationSec,
      0,
      3600,
      DEFAULT_PUSH_CONFIG.minDurationSec,
    ),
    notifyOnError:
      src.notifyOnError !== undefined
        ? Boolean(src.notifyOnError)
        : DEFAULT_PUSH_CONFIG.notifyOnError,
    notifyOnAskQuestion:
      src.notifyOnAskQuestion !== undefined
        ? Boolean(src.notifyOnAskQuestion)
        : DEFAULT_PUSH_CONFIG.notifyOnAskQuestion,
    cooldownSec: clampInt(src.cooldownSec, 0, 300, DEFAULT_PUSH_CONFIG.cooldownSec),
  };
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // Best effort
  }
}

export function loadPushConfig(dataDir: string): PushNotifyConfig {
  const filePath = path.join(dataDir, CONFIG_FILENAME);
  const parsed = readJsonSafe<Partial<PushNotifyConfig>>(filePath);
  return normalizePushConfig(parsed);
}

export function savePushConfig(
  dataDir: string,
  patch: Partial<PushNotifyConfig>,
): PushNotifyConfig {
  const current = loadPushConfig(dataDir);
  const merged = normalizePushConfig({ ...current, ...patch });
  writeJsonAtomic(path.join(dataDir, CONFIG_FILENAME), merged);
  return merged;
}

export function loadPushStatus(dataDir: string): PushDeliveryStatus | null {
  const filePath = path.join(dataDir, STATUS_FILENAME);
  const parsed = readJsonSafe<PushDeliveryStatus>(filePath);
  if (!parsed || typeof parsed.sentAt !== "number" || typeof parsed.ok !== "boolean") {
    return null;
  }
  return parsed;
}

export function savePushStatus(dataDir: string, status: PushDeliveryStatus): void {
  writeJsonAtomic(path.join(dataDir, STATUS_FILENAME), status);
}

export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseBarkEndpoint(
  barkTarget: string,
  barkServerUrl?: string,
): ParsedBarkEndpoint | null {
  const target = barkTarget.trim();
  if (!target) return null;

  if (/^https?:\/\//i.test(target)) {
    let u: URL;
    try {
      u = new URL(target);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length === 0) return null;

    let serverBase = u.origin;
    let rawKey = segs[0];
    if (u.hostname.toLowerCase() === "api.day.app" || segs.length === 1) {
      serverBase = u.origin;
      rawKey = segs[0];
    } else if (
      segs.length === 2 &&
      ["bark", "push", "api"].includes(segs[0].toLowerCase()) &&
      /^[A-Za-z0-9._-]+$/.test(segs[1])
    ) {
      serverBase = `${u.origin}/${segs[0]}`;
      rawKey = segs[1];
    }

    const deviceKey = safeDecodeURIComponent(rawKey).trim();
    if (!deviceKey || deviceKey.toLowerCase() === "push") return null;
    return {
      endpoint: `${serverBase.replace(/\/+$/, "")}/push`,
      deviceKey,
    };
  }

  const firstSeg = target.split("/").map((s) => s.trim()).find(Boolean) || "";
  const deviceKey = safeDecodeURIComponent(firstSeg).trim();
  if (!deviceKey || deviceKey.toLowerCase() === "push") return null;

  const serverBase =
    (barkServerUrl || DEFAULT_PUSH_CONFIG.barkServerUrl)
      .trim()
      .replace(/\/+$/, "") || DEFAULT_PUSH_CONFIG.barkServerUrl;
  if (!isValidHttpUrl(serverBase)) return null;

  return {
    endpoint: `${serverBase}/push`,
    deviceKey,
  };
}

export function isPushConfigured(config: PushNotifyConfig): boolean {
  if (config.channel === "webhook") {
    return isValidHttpUrl(config.webhookUrl);
  }
  return parseBarkEndpoint(config.barkTarget, config.barkServerUrl) !== null;
}

export function getPushSnapshot(dataDir: string): PushSnapshot {
  const config = loadPushConfig(dataDir);
  return {
    config,
    configured: isPushConfigured(config),
    status: loadPushStatus(dataDir),
  };
}

export async function sendPushNotification(
  config: PushNotifyConfig,
  payload: PushPayload,
  timeoutMs = 8000,
): Promise<PushSendResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));

  try {
    if (config.channel === "bark") {
      const parsed = parseBarkEndpoint(config.barkTarget, config.barkServerUrl);
      if (!parsed) {
        return {
          ok: false,
          channel: "bark",
          message: "请先填写有效的 Bark Key 或完整推送链接",
          elapsedMs: Date.now() - startedAt,
        };
      }

      const bodyObj: Record<string, unknown> = {
        device_key: parsed.deviceKey,
        title: payload.title,
        body: payload.body,
        level: config.barkLevel,
        group: config.barkGroup.trim() || DEFAULT_PUSH_CONFIG.barkGroup,
      };
      if (payload.subtitle && payload.subtitle.trim()) {
        bodyObj.subtitle = payload.subtitle.trim();
      }
      if (config.barkSound.trim()) {
        bodyObj.sound = config.barkSound.trim();
      }
      if (config.barkIcon.trim() && isValidHttpUrl(config.barkIcon)) {
        bodyObj.icon = config.barkIcon.trim();
      }

      const res = await fetch(parsed.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });

      const rawText = await res.text();
      let parsedJson: { code?: unknown; message?: unknown } | null = null;
      try {
        parsedJson = JSON.parse(rawText) as { code?: unknown; message?: unknown };
      } catch {
        parsedJson = null;
      }

      const apiCode =
        parsedJson && typeof parsedJson.code === "number"
          ? parsedJson.code
          : undefined;
      const apiMsg =
        parsedJson && typeof parsedJson.message === "string"
          ? parsedJson.message.trim()
          : "";

      const ok = res.ok && (apiCode === undefined || apiCode === 200);
      const elapsedMs = Date.now() - startedAt;
      if (ok) {
        return {
          ok: true,
          channel: "bark",
          statusCode: res.status,
          message: apiMsg || "推送成功",
          elapsedMs,
        };
      }
      return {
        ok: false,
        channel: "bark",
        statusCode: res.status,
        message:
          apiMsg ||
          rawText.trim().slice(0, 160) ||
          `HTTP ${res.status}`,
        elapsedMs,
      };
    }

    const webhookUrl = config.webhookUrl.trim();
    if (!isValidHttpUrl(webhookUrl)) {
      return {
        ok: false,
        channel: "webhook",
        message: "请先填写有效的 Webhook URL (http/https)",
        elapsedMs: Date.now() - startedAt,
      };
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
    };
    if (config.webhookAuthHeader.trim()) {
      headers.Authorization = config.webhookAuthHeader.trim();
    }

    const webhookBody = {
      source: "antigravity",
      event: payload.event,
      title: payload.title,
      subtitle: payload.subtitle || "",
      body: payload.body,
      text: [payload.title, payload.subtitle, payload.body]
        .filter(Boolean)
        .join("\n"),
      project: payload.project || "",
      elapsedSec: payload.elapsedSec ?? null,
      terminationReason: payload.terminationReason || "",
      conversationId: payload.conversationId || "",
      timestamp: payload.timestamp,
    };

    const res = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(webhookBody),
      signal: controller.signal,
    });
    const rawText = await res.text();
    const elapsedMs = Date.now() - startedAt;
    if (res.ok) {
      return {
        ok: true,
        channel: "webhook",
        statusCode: res.status,
        message: "Webhook 推送成功",
        elapsedMs,
      };
    }
    return {
      ok: false,
      channel: "webhook",
      statusCode: res.status,
      message: rawText.trim().slice(0, 160) || `HTTP ${res.status}`,
      elapsedMs,
    };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || /abort/i.test(err.message));
    return {
      ok: false,
      channel: config.channel,
      message: isAbort
        ? `请求超时 (${Math.round(timeoutMs / 1000)}s)`
        : err instanceof Error
          ? err.message
          : String(err),
      elapsedMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendAndRecordPush(
  dataDir: string,
  config: PushNotifyConfig,
  payload: PushPayload,
  timeoutMs = 8000,
): Promise<PushSendResult> {
  const result = await sendPushNotification(config, payload, timeoutMs);
  savePushStatus(dataDir, {
    sentAt: Date.now(),
    event: payload.event,
    channel: result.channel,
    title: payload.title,
    ok: result.ok,
    statusCode: result.statusCode,
    message: result.message,
    elapsedMs: result.elapsedMs,
  });
  return result;
}

export function formatPushElapsed(elapsedSec?: number): string {
  if (typeof elapsedSec !== "number" || !Number.isFinite(elapsedSec) || elapsedSec < 0) {
    return "";
  }
  const s = Math.round(elapsedSec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m${rem}s`;
}

export function cleanPushText(raw: string, maxLen: number): string {
  if (!raw || maxLen <= 0) return "";
  let text = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_#>~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return text;
}

export function extractProjectName(
  cwd?: string,
  workspacePaths?: string[],
): string {
  const candidate =
    (typeof cwd === "string" && cwd.trim()) ||
    (Array.isArray(workspacePaths) &&
      typeof workspacePaths[0] === "string" &&
      workspacePaths[0].trim()) ||
    "";
  if (!candidate) return "Antigravity";
  const normalized = candidate.replace(/[\\/]+$/, "");
  const base = path.basename(normalized);
  return base || "Antigravity";
}
