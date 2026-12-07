import fs from "node:fs";
import path from "node:path";

interface HookInput {
  conversationId?: string;
  hookEventName?: string;
  error?: string;
  invocationNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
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

function runHook(): Record<string, unknown> {
  const rawStdin = fs.readFileSync(0, "utf8").trim();
  if (!rawStdin) return {};

  const input = JSON.parse(rawStdin) as HookInput;
  const event = input.hookEventName || "";
  const conversationId = (input.conversationId || "").trim();
  if (!conversationId) return {};

  const dataDir = resolveDataDir();
  const watchesDir = path.join(dataDir, "watches");
  const bindingsPath = path.join(watchesDir, "hook-bindings.json");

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
    if (
      input.terminationReason !== "NO_TOOL_CALL" ||
      input.continuationActive === true ||
      input.fullyIdle !== true
    ) {
      return {};
    }

    const bindings = readJsonSafe<BindingsMap>(bindingsPath);
    const binding = bindings?.[conversationId];
    if (
      !binding ||
      binding.watched ||
      binding.reminded ||
      Date.now() - binding.dispatchedAt > TEN_MINUTES_MS
    ) {
      return {};
    }

    if (hasLiveWatcherOrDelivered(watchesDir, binding.watchId)) {
      binding.watched = true;
      writeBindingsAtomic(bindingsPath, bindings!);
      return {};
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

  if (event === "PreInvocation") {
    if (input.invocationNum !== 1) return {};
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

try {
  const result = runHook();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch {
  process.stdout.write("{}\n");
}
process.exit(0);
