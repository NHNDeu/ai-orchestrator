import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  cleanPushText,
  extractProjectName,
  formatPushElapsed,
  isPushConfigured,
  loadPushConfig,
  sendAndRecordPush,
  type PushEventKind,
  type PushNotifyConfig,
  type PushPayload,
} from "./push-notify.js";

interface HookInput {
  conversationId?: string;
  hookEventName?: string;
  error?: string;
  invocationNum?: number;
  executionNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  cwd?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  lastUserInput?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface ConversationPushState {
  startedAt?: number;
  waitingBackground?: boolean;
  lastUserInput?: string;
  cwd?: string;
  lastPushAt?: number;
  lastPushEvent?: PushEventKind;
  updatedAt: number;
}

type PushStateMap = Record<string, ConversationPushState>;

interface PushJobFile {
  dataDir: string;
  config: PushNotifyConfig;
  payload: PushPayload;
}

interface LatestDispatch {
  watchId: string;
  notifId: string;
  kind: "batch" | "resume";
  batchId?: string;
  taskIds: string[];
  title: string;
  createdAt: number;
  timeoutSec?: number;
}

interface HookBinding {
  watchId: string;
  batchId?: string;
  taskIds: string[];
  title: string;
  dispatchedAt: number;
  watched: boolean;
  reminded: boolean;
  preInvInjected: boolean;
}

type BindingsMap = Record<string, HookBinding>;

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const WATCHING_MAX_AGE_MS = 45 * 60 * 1000;

function resolveDataDir(): string {
  return (
    process.env.PLUGIN_DATA ||
    process.env.AI_ORCHESTRATOR_DATA_DIR ||
    path.resolve(__dirname, "..", "data")
  );
}

function unwrapString(val: unknown): string {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall through to raw string
    }
  }
  return trimmed;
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

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeBindingsAtomic(filePath: string, bindings: BindingsMap): void {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const pruned: BindingsMap = {};
    for (const [convId, b] of Object.entries(bindings)) {
      if (b && typeof b.dispatchedAt === "number" && now - b.dispatchedAt <= SIX_HOURS_MS) {
        pruned[convId] = b;
      }
    }
    const tmp = `${filePath}.${process.pid}.${now}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pruned, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // Best effort
  }
}

function detectOrchestratorTool(toolCall?: HookInput["toolCall"]): string | null {
  if (!toolCall) return null;
  const name = (toolCall.name || "").trim();
  const args = toolCall.args ?? {};
  if (name === "call_mcp_tool") {
    const serverName = unwrapString(args.ServerName);
    const toolName = unwrapString(args.ToolName);
    if (serverName !== "ai-orchestrator_hub") return null;
    if (
      toolName === "dispatch_workers" ||
      toolName === "resume_worker" ||
      toolName === "workers_status"
    ) {
      return toolName;
    }
    return null;
  }
  for (const target of ["dispatch_workers", "resume_worker", "workers_status"]) {
    if (name === target || name.endsWith(`_${target}`) || name.includes(target)) {
      return target;
    }
  }
  return null;
}

function hasLiveWatcherOrDelivered(watchesDir: string, watchId: string): boolean {
  const deliveredPath = path.join(watchesDir, `${watchId}.delivered`);
  if (fs.existsSync(deliveredPath)) return true;

  const watchingPath = path.join(watchesDir, `${watchId}.watching`);
  const watching = readJsonSafe<{ pid?: number; startedAt?: number }>(watchingPath);
  if (!watching) return false;
  const ageMs =
    typeof watching.startedAt === "number" ? Date.now() - watching.startedAt : 0;
  if (
    ageMs < WATCHING_MAX_AGE_MS &&
    typeof watching.pid === "number" &&
    isPidAlive(watching.pid)
  ) {
    return true;
  }
  return false;
}

function isSubagentWorker(): boolean {
  return process.env.ORCHESTRATOR_WORKER === "1";
}

function writePushStateAtomic(filePath: string, state: PushStateMap): void {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const pruned: PushStateMap = {};
    for (const [convId, s] of Object.entries(state)) {
      if (s && typeof s.updatedAt === "number" && now - s.updatedAt <= SIX_HOURS_MS) {
        pruned[convId] = s;
      }
    }
    const tmp = `${filePath}.${process.pid}.${now}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pruned, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // Best effort
  }
}

function extractAskQuestionSummary(args?: Record<string, unknown>): string {
  const fallback = "Antigravity 需要你做选择，请回到电脑确认。";
  if (!args) return fallback;

  let questionsRaw: unknown = args.questions;
  if (typeof questionsRaw === "string") {
    try {
      questionsRaw = JSON.parse(questionsRaw);
    } catch {
      // Ignore malformed JSON string
    }
  }

  const collected: string[] = [];
  if (Array.isArray(questionsRaw)) {
    for (const item of questionsRaw) {
      if (typeof item === "string" && item.trim()) {
        collected.push(cleanPushText(item, 90));
      } else if (item && typeof item === "object") {
        const q = (item as { question?: unknown }).question;
        if (typeof q === "string" && q.trim()) {
          collected.push(cleanPushText(q, 90));
        }
      }
      if (collected.length >= 2) break;
    }
  }

  if (collected.length > 0) {
    return cleanPushText(collected.join("；"), 160) || fallback;
  }

  for (const key of ["question", "prompt", "message"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return cleanPushText(val, 160) || fallback;
    }
  }
  return fallback;
}

function extractLastReplyPreview(transcriptPath?: string, maxLen = 120): string {
  const filePath = (transcriptPath || "").trim();
  if (!filePath) return "";
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.size) return "";
    const maxBytes = 65536;
    const offset = Math.max(0, stat.size - maxBytes);
    const readLen = stat.size - offset;
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const n = fs.readSync(
        fd,
        buf,
        totalRead,
        readLen - totalRead,
        offset + totalRead,
      );
      if (n <= 0) break;
      totalRead += n;
    }
    const text = buf.subarray(0, totalRead).toString("utf8");
    const lines = text.split(/\r?\n/);
    if (offset > 0 && lines.length > 1) {
      lines.shift();
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as {
          type?: unknown;
          source?: unknown;
          content?: unknown;
          response?: unknown;
          text?: unknown;
        };
        if (obj.type !== "PLANNER_RESPONSE" && obj.source !== "MODEL") continue;
        const candidate =
          typeof obj.content === "string" && obj.content.trim()
            ? obj.content
            : typeof obj.response === "string" && obj.response.trim()
              ? obj.response
              : typeof obj.text === "string" && obj.text.trim()
                ? obj.text
                : "";
        if (candidate) {
          return cleanPushText(candidate, maxLen);
        }
      } catch {
        // Ignore malformed transcript lines
      }
    }
  } catch {
    // Best effort
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
    }
  }
  return "";
}

function enqueuePushNotification(
  dataDir: string,
  config: PushNotifyConfig,
  payload: PushPayload,
): void {
  try {
    const watchesDir = path.join(dataDir, "watches");
    fs.mkdirSync(watchesDir, { recursive: true });
    const jobPath = path.join(
      watchesDir,
      `push-job-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`,
    );
    const job: PushJobFile = { dataDir, config, payload };
    fs.writeFileSync(jobPath, JSON.stringify(job), "utf8");

    const scriptPath =
      typeof __filename === "string" && __filename ? __filename : process.argv[1];
    const child = spawn(process.execPath, [scriptPath, "--send-push", jobPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env },
    });
    child.unref();
  } catch {
    // Best effort: never block Antigravity hook loop
  }
}

async function runPushJobWorker(jobPath: string): Promise<void> {
  try {
    const raw = fs.readFileSync(jobPath, "utf8");
    try {
      fs.unlinkSync(jobPath);
    } catch {
      // Ignore unlink errors
    }
    const job = JSON.parse(raw) as PushJobFile;
    if (job && job.dataDir && job.config && job.payload) {
      await sendAndRecordPush(job.dataDir, job.config, job.payload, 8000);
    }
  } catch {
    // Ignore background worker errors
  }
}

function checkWakeupGuardStop(
  watchesDir: string,
  bindingsPath: string,
  conversationId: string,
  input: HookInput,
): Record<string, unknown> | null {
  if (
    input.terminationReason !== "NO_TOOL_CALL" ||
    input.continuationActive === true ||
    input.fullyIdle !== true
  ) {
    return null;
  }

  const bindings = readJsonSafe<BindingsMap>(bindingsPath);
  const binding = bindings?.[conversationId];
  if (
    !binding ||
    binding.watched ||
    binding.reminded ||
    Date.now() - binding.dispatchedAt > TEN_MINUTES_MS
  ) {
    return null;
  }

  if (hasLiveWatcherOrDelivered(watchesDir, binding.watchId)) {
    binding.watched = true;
    writeBindingsAtomic(bindingsPath, bindings!);
    return null;
  }

  const donePath = path.join(watchesDir, `${binding.watchId}.done.json`);
  binding.reminded = true;
  writeBindingsAtomic(bindingsPath, bindings!);

  if (fs.existsSync(donePath)) {
    return {
      decision: "continue",
      reason:
        "[AI Orchestrator] 刚才派发的子代理任务已完成，请立即调用 workers_status (waitSec: 0) 获取结果并向用户简洁汇报。",
    };
  }

  return {
    decision: "continue",
    reason:
      "[AI Orchestrator Guard] 你刚刚派发了后台子代理，但尚未挂载完成监听器（当前对话无活跃后台任务，直接结束将无法自动唤醒）。请立即用 run_command（WaitMsBeforeAsync: 500）执行刚返回的 watchCommand 后再结束本轮；若终端受限请改用 flash_lite 子代理守候或 schedule 兜底。",
  };
}

const ERROR_TERMINATION_LABELS: Record<string, string> = {
  ERROR: "执行出错",
  MAX_INVOCATIONS: "达到最大调用轮数上限",
  MAX_FORCED_INVOCATIONS: "达到强制续接上限",
  MAX_TOKEN_BUDGET_EXCEEDED: "超出 Token 预算上限",
};

function runHook(): Record<string, unknown> {
  const rawStdin = fs.readFileSync(0, "utf8").trim();
  if (!rawStdin) return {};

  const input = JSON.parse(rawStdin) as HookInput;
  const event = input.hookEventName || "";
  const conversationId = (input.conversationId || "").trim();
  if (!conversationId) {
    return event === "PreToolUse" ? { decision: "allow" } : {};
  }

  const dataDir = resolveDataDir();
  const watchesDir = path.join(dataDir, "watches");
  const bindingsPath = path.join(watchesDir, "hook-bindings.json");
  const pushStatePath = path.join(watchesDir, "push-state.json");

  if (event === "PreToolUse") {
    const toolName = (input.toolCall?.name || "").toLowerCase();
    if (toolName.includes("ask_question") && !isSubagentWorker()) {
      const config = loadPushConfig(dataDir);
      if (config.enabled && config.notifyOnAskQuestion && isPushConfigured(config)) {
        const pushStates = readJsonSafe<PushStateMap>(pushStatePath) ?? {};
        const prev = pushStates[conversationId];
        const now = Date.now();
        if (now - (prev?.lastPushAt ?? 0) >= config.cooldownSec * 1000) {
          const project = extractProjectName(
            input.cwd || prev?.cwd,
            input.workspacePaths,
          );
          const summary = extractAskQuestionSummary(input.toolCall?.args);
          const elapsedSec =
            typeof prev?.startedAt === "number"
              ? Math.max(0, Math.round((now - prev.startedAt) / 1000))
              : undefined;
          pushStates[conversationId] = {
            ...prev,
            cwd: input.cwd || prev?.cwd || input.workspacePaths?.[0],
            lastUserInput: input.lastUserInput || prev?.lastUserInput,
            lastPushAt: now,
            lastPushEvent: "ask_question",
            updatedAt: now,
          };
          writePushStateAtomic(pushStatePath, pushStates);
          enqueuePushNotification(dataDir, config, {
            event: "ask_question",
            title: "❓ Antigravity 等你做决定",
            subtitle: project,
            body: summary,
            project,
            elapsedSec,
            conversationId,
            timestamp: now,
          });
        }
      }
    }
    return { decision: "allow" };
  }

  if (event === "PostToolUse") {
    if (input.error) return {};
    const toolName = input.toolCall?.name || "";
    const orchTool = detectOrchestratorTool(input.toolCall);

    if (orchTool === "dispatch_workers" || orchTool === "resume_worker") {
      const latest = readJsonSafe<LatestDispatch>(
        path.join(watchesDir, "latest-dispatch.json"),
      );
      if (latest && latest.watchId && Date.now() - latest.createdAt < 30_000) {
        const bindings = readJsonSafe<BindingsMap>(bindingsPath) ?? {};
        bindings[conversationId] = {
          watchId: latest.watchId,
          batchId: latest.batchId,
          taskIds: Array.isArray(latest.taskIds) ? latest.taskIds : [],
          title: latest.title || latest.watchId,
          dispatchedAt: Date.now(),
          watched: false,
          reminded: false,
          preInvInjected: false,
        };
        writeBindingsAtomic(bindingsPath, bindings);
      }
      return {};
    }

    if (toolName === "run_command") {
      const cmd = unwrapString(input.toolCall?.args?.CommandLine);
      if (cmd.includes("wait.cjs")) {
        const bindings = readJsonSafe<BindingsMap>(bindingsPath);
        const binding = bindings?.[conversationId];
        if (binding && !binding.watched) {
          binding.watched = true;
          writeBindingsAtomic(bindingsPath, bindings!);
        }
      }
      return {};
    }

    if (orchTool === "workers_status") {
      const bindings = readJsonSafe<BindingsMap>(bindingsPath);
      const binding = bindings?.[conversationId];
      if (binding) {
        const donePath = path.join(watchesDir, `${binding.watchId}.done.json`);
        if (fs.existsSync(donePath)) {
          binding.watched = true;
          binding.preInvInjected = true;
          writeBindingsAtomic(bindingsPath, bindings!);
        }
      }
      return {};
    }

    return {};
  }

  if (event === "Stop") {
    const guardResult = checkWakeupGuardStop(
      watchesDir,
      bindingsPath,
      conversationId,
      input,
    );
    if (guardResult) {
      return guardResult;
    }

    if (isSubagentWorker()) return {};

    const pushStates = readJsonSafe<PushStateMap>(pushStatePath) ?? {};
    const prev = pushStates[conversationId];
    const now = Date.now();

    if (input.fullyIdle === false) {
      pushStates[conversationId] = {
        ...prev,
        waitingBackground: true,
        cwd: input.cwd || prev?.cwd || input.workspacePaths?.[0],
        lastUserInput: input.lastUserInput || prev?.lastUserInput,
        updatedAt: now,
      };
      writePushStateAtomic(pushStatePath, pushStates);
      return {};
    }

    const reason = (input.terminationReason || "").trim();
    if (reason === "USER_CANCELED") {
      pushStates[conversationId] = {
        ...prev,
        waitingBackground: false,
        startedAt: undefined,
        updatedAt: now,
      };
      writePushStateAtomic(pushStatePath, pushStates);
      return {};
    }

    const config = loadPushConfig(dataDir);
    const elapsedSec =
      typeof prev?.startedAt === "number"
        ? Math.max(0, Math.round((now - prev.startedAt) / 1000))
        : undefined;

    if (!config.enabled || !isPushConfigured(config)) {
      pushStates[conversationId] = {
        ...prev,
        waitingBackground: false,
        startedAt: undefined,
        updatedAt: now,
      };
      writePushStateAtomic(pushStatePath, pushStates);
      return {};
    }

    const isErrorReason = reason in ERROR_TERMINATION_LABELS;
    const withinCooldown =
      now - (prev?.lastPushAt ?? 0) < config.cooldownSec * 1000;

    if (isErrorReason) {
      if (!config.notifyOnError || withinCooldown) {
        pushStates[conversationId] = {
          ...prev,
          waitingBackground: false,
          startedAt: undefined,
          updatedAt: now,
        };
        writePushStateAtomic(pushStatePath, pushStates);
        return {};
      }

      const project = extractProjectName(
        input.cwd || prev?.cwd,
        input.workspacePaths,
      );
      const elapsedLabel = formatPushElapsed(elapsedSec);
      const subtitle = elapsedLabel
        ? `${project} · 用时 ${elapsedLabel}`
        : project;
      const reasonLabel = ERROR_TERMINATION_LABELS[reason] || reason;
      const errDesc = cleanPushText(input.error || "", 120);
      const taskDesc = cleanPushText(
        input.lastUserInput || prev?.lastUserInput || "",
        60,
      );
      const body =
        [reasonLabel, errDesc, taskDesc ? `任务：${taskDesc}` : ""]
          .filter(Boolean)
          .join(" | ") || "Antigravity 执行中断，请返回查看详情。";

      pushStates[conversationId] = {
        ...prev,
        waitingBackground: false,
        startedAt: undefined,
        lastPushAt: now,
        lastPushEvent: "task_error",
        updatedAt: now,
      };
      writePushStateAtomic(pushStatePath, pushStates);

      enqueuePushNotification(dataDir, config, {
        event: "task_error",
        title:
          reason === "ERROR"
            ? "❌ Antigravity 执行出错"
            : "⚠️ Antigravity 任务中止",
        subtitle,
        body,
        project,
        elapsedSec,
        terminationReason: reason,
        conversationId,
        timestamp: now,
      });
      return {};
    }

    const meetsDuration =
      config.minDurationSec <= 0 ||
      (elapsedSec !== undefined && elapsedSec >= config.minDurationSec);

    if (!meetsDuration || withinCooldown) {
      pushStates[conversationId] = {
        ...prev,
        waitingBackground: false,
        startedAt: undefined,
        updatedAt: now,
      };
      writePushStateAtomic(pushStatePath, pushStates);
      return {};
    }

    const project = extractProjectName(
      input.cwd || prev?.cwd,
      input.workspacePaths,
    );
    const elapsedLabel = formatPushElapsed(elapsedSec);
    const subtitle = elapsedLabel
      ? `${project} · 用时 ${elapsedLabel}`
      : project;
    const taskDesc = cleanPushText(
      input.lastUserInput || prev?.lastUserInput || "",
      60,
    );
    const replyPreview = extractLastReplyPreview(input.transcriptPath, 120);

    let body = "当前对话已执行完成，请返回查看结果。";
    if (taskDesc && replyPreview) {
      body = `任务：${taskDesc}\n结果：${replyPreview}`;
    } else if (replyPreview) {
      body = replyPreview;
    } else if (taskDesc) {
      body = `已完成：${taskDesc}`;
    }

    pushStates[conversationId] = {
      ...prev,
      waitingBackground: false,
      startedAt: undefined,
      lastPushAt: now,
      lastPushEvent: "task_completed",
      updatedAt: now,
    };
    writePushStateAtomic(pushStatePath, pushStates);

    enqueuePushNotification(dataDir, config, {
      event: "task_completed",
      title: "✅ Antigravity 任务完成",
      subtitle,
      body,
      project,
      elapsedSec,
      terminationReason: reason || "NO_TOOL_CALL",
      conversationId,
      timestamp: now,
    });
    return {};
  }

  if (event === "PreInvocation") {
    if (input.invocationNum !== 1) return {};

    if (!isSubagentWorker()) {
      const pushStates = readJsonSafe<PushStateMap>(pushStatePath) ?? {};
      const prev = pushStates[conversationId];
      const now = Date.now();
      const preservedStart =
        prev?.waitingBackground && typeof prev.startedAt === "number"
          ? prev.startedAt
          : now;
      const nextCwd =
        (typeof input.cwd === "string" && input.cwd.trim()) ||
        (Array.isArray(input.workspacePaths) &&
          typeof input.workspacePaths[0] === "string" &&
          input.workspacePaths[0].trim()) ||
        prev?.cwd;
      const nextUserInput =
        (typeof input.lastUserInput === "string" && input.lastUserInput.trim()) ||
        prev?.lastUserInput;

      pushStates[conversationId] = {
        ...prev,
        startedAt: preservedStart,
        waitingBackground: false,
        cwd: nextCwd,
        lastUserInput: nextUserInput,
        updatedAt: now,
      };
      writePushStateAtomic(pushStatePath, pushStates);
    }

    const bindings = readJsonSafe<BindingsMap>(bindingsPath);
    const binding = bindings?.[conversationId];
    if (!binding || binding.preInvInjected) return {};

    const donePath = path.join(watchesDir, `${binding.watchId}.done.json`);
    const deliveredPath = path.join(watchesDir, `${binding.watchId}.delivered`);
    if (fs.existsSync(donePath) && !fs.existsSync(deliveredPath)) {
      const doneData = readJsonSafe<{ summaryText?: string }>(donePath);
      if (doneData?.summaryText) {
        binding.preInvInjected = true;
        writeBindingsAtomic(bindingsPath, bindings!);
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: doneData.summaryText,
              },
            },
          ],
        };
      }
    }
    return {};
  }

  return {};
}

if (process.argv[2] === "--send-push" && process.argv[3]) {
  void runPushJobWorker(process.argv[3]).finally(() => {
    process.exit(0);
  });
} else {
  try {
    const result = runHook();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
  process.exit(0);
}
