import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  CodexOrchestrator,
  type CodexTask,
  type DashboardSnapshot,
} from "./codex-runner.js";
import { UuRemoteManager } from "./uu/manager.js";
import { registerUuTools } from "./uu/tools.js";
import {
  getPushSnapshot,
  isPushConfigured,
  savePushConfig,
  sendAndRecordPush,
  type PushNotifyConfig,
} from "./push-notify.js";

const APP_URI = "ui://ai-orchestrator/dashboard.html";
const INLINE_URI = "ui://ai-orchestrator/inline.html";

function parseDataDirArg(argv: string[]): string {
  for (const arg of argv) {
    if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (val) return val;
    }
  }
  return path.resolve(__dirname, "..", "data");
}

function loadHtmlBundle(overrideEnv: string, defaultFilename: string, missingLabel: string): string {
  const overridePath = process.env[overrideEnv];
  const htmlPath = overridePath
    ? path.resolve(overridePath)
    : path.join(__dirname, defaultFilename);
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html><body><p>${missingLabel} missing at ${htmlPath}</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function loadDashboardHtml(): string {
  return loadHtmlBundle("CODEX_ORCHESTRATOR_HTML", "dashboard.html", "Dashboard bundle");
}

function loadInlineHtml(): string {
  return loadHtmlBundle("CODEX_ORCHESTRATOR_INLINE_HTML", "inline.html", "Inline UI bundle");
}

function buildWatchCommand(dataDir: string, watchId: string, timeoutSec: number): string {
  const waitScript = path.join(__dirname, "wait.cjs").replace(/\\/g, "/");
  const normDataDir = path.resolve(dataDir).replace(/\\/g, "/");
  return `node "${waitScript}" --data-dir "${normDataDir}" --watch "${watchId}" --timeout ${timeoutSec}`;
}

function formatDurationShort(startedAt?: number, finishedAt?: number): string {
  if (!startedAt) return "-";
  const sec = Math.max(0, Math.round(((finishedAt ?? Date.now()) - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function formatEnvSummaryText(snapshot: DashboardSnapshot): string {
  const { summary, environment, settings } = snapshot;
  const q = environment.quota;
  const c = environment.claude;
  const stratLabels: Record<string, string> = {
    "cost-smart": "省钱优先",
    "quality-first": "质量优先",
    "codex-only": "仅 GPT",
    "claude-only": "仅 Claude",
  };
  const gptLine = `GPT: ${environment.loggedIn ? "已登录" : environment.loginMessage} · ${q.summary} (可调度:${q.canAutoUse ? "是" : "否"})`;
  const claudeTag =
    c.activeBackend === "agy"
      ? "AGY"
      : c.activeBackend === "claude-cli"
        ? "API"
        : "未就绪";
  const claudeLine = `Claude (${claudeTag}): ${c.canAutoUse ? "可用" : "受限"} · ${c.summary}`;
  const ctrlLine = `策略: ${stratLabels[settings.routingStrategy] || settings.routingStrategy} · Claude后端:${settings.claudeBackend} · 自动编排:${settings.autoOrchestrate ? "开" : "关"} · 自动通知:${settings.autoNotify ? "开" : "关"} · 并发:${settings.maxConcurrency} | 活跃:${summary.running} 排队:${summary.queued} 完成:${summary.completed} 失败:${summary.failed}`;
  return [gptLine, claudeLine, ctrlLine].join("\n");
}

function formatDashboardSummaryText(snapshot: DashboardSnapshot): string {
  const lines = [formatEnvSummaryText(snapshot)];
  const active = snapshot.tasks.filter(
    (t) => t.status === "running" || t.status === "queued",
  );
  if (active.length > 0) {
    lines.push("", `活跃任务 (${active.length}):`);
    for (const t of active.slice(0, 8)) {
      lines.push(
        `- [${t.id}] [${t.engine.toUpperCase()}] ${t.name} | ${t.status} ${t.progress}% | ${t.phase} | ${formatDurationShort(t.startedAt, t.finishedAt)}`,
      );
    }
  }
  return lines.join("\n");
}

function formatTasksStatusText(
  tasks: CodexTask[],
  includeOutputs = true,
): string {
  if (tasks.length === 0) {
    return "没有匹配的子代理任务。";
  }
  const activeCount = tasks.filter(
    (t) => t.status === "running" || t.status === "queued",
  ).length;
  const completedCount = tasks.filter((t) => t.status === "completed").length;
  const failedCount = tasks.filter((t) => t.status === "failed").length;
  const lines: string[] = [
    `任务状态: 共 ${tasks.length} 项 · 完成 ${completedCount} · 运行/排队 ${activeCount}${failedCount > 0 ? ` · 失败 ${failedCount}` : ""}`,
    "",
  ];
  for (const t of tasks) {
    const duration = formatDurationShort(t.startedAt, t.finishedAt);
    const costPart =
      typeof t.costUsd === "number" && t.costUsd > 0
        ? ` | $${t.costUsd.toFixed(4)}`
        : "";
    const engLabel =
      t.engine === "claude"
        ? t.claudeBackend === "agy"
          ? "CLAUDE·AGY"
          : t.claudeBackend === "claude-cli"
            ? "CLAUDE·API"
            : "CLAUDE"
        : "CODEX";
    lines.push(
      `### [${t.id}] [${engLabel}] ${t.name} — ${t.status.toUpperCase()} (${t.progress}%)`,
    );
    lines.push(
      `- 模型: ${t.model}/${t.effort} | 模式: ${t.mode}${t.worktree ? "+worktree" : ""} | 用时: ${duration}${costPart} | 阶段: ${t.phase}`,
    );
    if (t.worktreePath) {
      lines.push(`- Worktree 路径: ${t.worktreePath}`);
    }
    if (t.changedFiles.length > 0) {
      lines.push(`- 变更文件: ${t.changedFiles.join(", ")}`);
    }
    if (includeOutputs && t.finalMessage) {
      const preview =
        t.finalMessage.length > 4000
          ? `${t.finalMessage.slice(0, 4000)}\n... (已截断，完整内容见看板)`
          : t.finalMessage;
      lines.push(`- 输出:\n${preview}`);
    }
    if (t.error) {
      lines.push(`- 错误: ${t.error}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const orchestrator = new CodexOrchestrator(dataDir);
  const uuManager = new UuRemoteManager(dataDir, (watchId, timeoutSec) =>
    buildWatchCommand(dataDir, watchId, timeoutSec),
  );
  const withUu = (snap: DashboardSnapshot): Record<string, unknown> => ({
    ...(snap as unknown as Record<string, unknown>),
    uu: uuManager.getCachedSnapshot(),
  });
  const withUiState = (snap: DashboardSnapshot): Record<string, unknown> => ({
    ...withUu(snap),
    push: getPushSnapshot(dataDir),
  });

  const server = new McpServer({
    name: "ai-orchestrator",
    version: "2.0.0",
  });

  server.registerResource(
    "ai-orchestrator-dashboard",
    APP_URI,
    {
      title: "AI Orchestrator Dashboard",
      description:
        "Live dual-engine progress-bar dashboard for parallel GPT/Codex and Claude Code subagents",
      mimeType: "text/html;profile=mcp-app",
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: "text/html;profile=mcp-app",
          text: loadDashboardHtml(),
        },
      ],
    }),
  );

  server.registerResource(
    "ai-orchestrator-inline",
    INLINE_URI,
    {
      title: "AI Orchestrator Inline Card",
      description:
        "Compact inline progress and approval card for chat conversations",
      mimeType: "text/html;profile=mcp-app",
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: INLINE_URI,
          mimeType: "text/html;profile=mcp-app",
          text: loadInlineHtml(),
        },
      ],
    }),
  );

  // ---------------------------------------------------------------------------
  // Model-facing tools (6 tools, all short names <= 64 chars with prefix)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "open_dashboard",
    {
      title: "AI Orchestrator",
      description:
        "Open or refresh the unified GPT/Codex + Claude (Antigravity CLI / Static API) live progress-bar dashboard in the side pane. Call this whenever starting or monitoring parallel subagents.",
      inputSchema: {
        filterBatchId: z
          .string()
          .optional()
          .describe("Optional batch ID to highlight"),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "AI Orchestrator" },
            { type: "global", title: "AI Orchestrator" },
          ],
        },
      },
    },
    async () => {
      const snapshot = await orchestrator.getSnapshot({ includeLogs: true });
      return {
        content: [{ type: "text", text: formatDashboardSummaryText(snapshot) }],
        structuredContent: withUu(snapshot),
      };
    },
  );

  server.registerTool(
    "dispatch_workers",
    {
      title: "Dispatch GPT / Claude Subagents",
      description:
        "Launch one or more parallel GPT/Codex or Claude (Antigravity CLI / Claude Code API) subagents in the background. When engine/effort are omitted or 'auto', routes by cost-smart / quality-first strategy, live Plus/Antigravity quota, and USD budgets.",
      inputSchema: {
        batchTitle: z
          .string()
          .optional()
          .describe("Short title for this group of subagent tasks"),
        cwd: z
          .string()
          .optional()
          .describe("Default working directory for tasks that omit cwd"),
        respectQuota: z
          .boolean()
          .optional()
          .describe(
            "Check live quota/budget before dispatching (default: true). If both engines are exhausted, returns skippedDueToQuota=true.",
          ),
        notify: z
          .boolean()
          .optional()
          .describe(
            "Auto-notify the conversation when all tasks in this batch finish (default: true)",
          ),
        tasks: z
          .array(
            z.object({
              name: z.string().describe("Short display name for the worker"),
              prompt: z.string().describe("Clear task instructions"),
              engine: z
                .enum(["auto", "codex", "claude"])
                .optional()
                .describe(
                  "Target engine: 'auto' (default), 'codex' (ChatGPT Plus), or 'claude' (Antigravity built-in Claude via agy, or Claude Code API)",
                ),
              role: z
                .string()
                .optional()
                .describe("Role label, e.g. 'Backend Coder', 'Code Reviewer'"),
              cwd: z
                .string()
                .optional()
                .describe("Working directory override for this worker"),
              mode: z
                .enum(["read-only", "workspace-write", "review"])
                .optional()
                .describe("Sandbox mode (default: read-only)"),
              worktree: z
                .boolean()
                .optional()
                .describe(
                  "Run in an isolated Git worktree (recommended for parallel workspace-write tasks)",
                ),
              model: z
                .string()
                .optional()
                .describe(
                  "Optional model slug (e.g. gpt-6.2-sol, claude-sonnet-5-5, claude-opus-5-5)",
                ),
              effort: z
                .enum(["auto", "low", "medium", "high", "xhigh"])
                .optional()
                .describe(
                  "Reasoning effort (default 'auto': routes by complexity, quota, and budget)",
                ),
              preset: z
                .enum(["fast", "balanced", "deep"])
                .optional()
                .describe(
                  "Optional explicit tier override: fast=low, balanced=medium, deep=high",
                ),
              steps: z
                .array(z.string())
                .optional()
                .describe(
                  "Ordered milestone labels (3-5 items) to drive accurate progress bar updates",
                ),
              timeoutSec: z
                .number()
                .optional()
                .describe("Per-task timeout in seconds (30-1800)"),
            }),
          )
          .min(1)
          .describe("List of subagent tasks to enqueue"),
      },
      _meta: {
        ui: { resourceUri: INLINE_URI },
      },
    },
    async (args) => {
      const res = await orchestrator.dispatchBatch(args.tasks, {
        batchTitle: args.batchTitle,
        defaultCwd: args.cwd,
        respectQuota: args.respectQuota,
        notify: args.notify,
      });
      const snapshot = await orchestrator.getSnapshot({ includeLogs: false });
      if (res.skippedDueToQuota) {
        return {
          content: [
            {
              type: "text",
              text: `双引擎额度暂不可用（GPT: ${res.quota.summary} | Claude: ${res.claude.summary}），已跳过派发，请由原生直接处理。`,
            },
          ],
          structuredContent: {
            skippedDueToQuota: true,
            dispatchedBatchId: "",
            dispatchedTaskIds: [],
            summary: snapshot.summary,
            settings: snapshot.settings,
            serverTime: snapshot.serverTime,
          } as unknown as Record<string, unknown>,
        };
      }
      const { batchId, watchId, tasks } = res;
      const watchTimeoutSec = Math.min(
        3600,
        Math.max(600, ...tasks.map((t) => t.timeoutSec)) + 60,
      );
      const watchCommand =
        args.notify !== false && watchId
          ? buildWatchCommand(dataDir, watchId, watchTimeoutSec)
          : "";
      const lines = [
        `已派发 ${tasks.length} 个子代理 (batchId: ${batchId})：`,
        ...tasks.map(
          (t) =>
            `- [${t.id}] [${t.engine.toUpperCase()}] ${t.name} (${t.model}/${t.effort}, ${t.mode})`,
        ),
        watchCommand
          ? `请立即用 run_command（WaitMsBeforeAsync: 500）后台运行以下监听命令以实现原生完成唤醒：\n${watchCommand}`
          : "完成后将自动通知对话（或调用 `workers_status` 等待获取结果）。",
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          tasks,
          batchTitle: args.batchTitle,
          skippedDueToQuota: false,
          dispatchedBatchId: batchId,
          dispatchedTaskIds: tasks.map((t) => t.id),
          watchId,
          watchCommand,
          summary: snapshot.summary,
          settings: snapshot.settings,
          pendingNotifications: snapshot.pendingNotifications,
          deliveredNotificationIds: snapshot.deliveredNotificationIds,
          serverTime: snapshot.serverTime,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "workers_status",
    {
      title: "Get Workers Status",
      description:
        "Poll status, progress bars, changed files, token/USD usage, and final outputs of GPT/Claude subagents. Set waitSec (20-60) to wait efficiently until tasks finish.",
      inputSchema: {
        taskIds: z
          .array(z.string())
          .optional()
          .describe("Optional task IDs to filter"),
        batchId: z.string().optional().describe("Optional batch ID to filter"),
        waitSec: z
          .number()
          .min(0)
          .max(60)
          .optional()
          .describe(
            "Wait up to N seconds (max 60) for watched tasks to complete before returning",
          ),
        includeOutputs: z
          .boolean()
          .optional()
          .describe("Include final agent messages (default: true)"),
      },
    },
    async (args) => {
      const watched = await orchestrator.waitForTasks(
        { taskIds: args.taskIds, batchId: args.batchId },
        args.waitSec ?? 0,
      );
      const snapshot = await orchestrator.getSnapshot({ includeLogs: false });
      const activeCount = watched.filter(
        (t) => t.status === "running" || t.status === "queued",
      ).length;
      const completedCount = watched.filter(
        (t) => t.status === "completed",
      ).length;
      const failedCount = watched.filter((t) => t.status === "failed").length;
      return {
        content: [
          {
            type: "text",
            text: formatTasksStatusText(watched, args.includeOutputs ?? true),
          },
        ],
        structuredContent: {
          summary: snapshot.summary,
          allDone: activeCount === 0,
          activeCount,
          completedCount,
          failedCount,
          watchedTasks: watched.map((t) => ({
            ...t,
            logs: t.logs.slice(-15),
          })),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "resume_worker",
    {
      title: "Resume Worker Session",
      description:
        "Send a follow-up prompt to an existing GPT or Claude worker using its saved session/threadId (preserves history and prompt cache).",
      inputSchema: {
        taskId: z.string().describe("Existing task ID to resume"),
        prompt: z.string().describe("Follow-up instructions for this worker"),
        steps: z
          .array(z.string())
          .optional()
          .describe("Updated milestone labels for this follow-up turn"),
        timeoutSec: z.number().optional().describe("Timeout in seconds"),
        notify: z
          .boolean()
          .optional()
          .describe("Auto-notify conversation when finished (default: true)"),
      },
      _meta: {
        ui: { resourceUri: INLINE_URI, visibility: ["model", "app"] },
      },
    },
    async (args) => {
      const { task, watchId } = await orchestrator.resumeTask(args.taskId, args.prompt, {
        steps: args.steps,
        timeoutSec: args.timeoutSec,
        notify: args.notify,
      });
      const snapshot = await orchestrator.getSnapshot({ includeLogs: false });
      const watchTimeoutSec = Math.min(3600, Math.max(600, task.timeoutSec) + 60);
      const watchCommand =
        args.notify !== false && watchId
          ? buildWatchCommand(dataDir, watchId, watchTimeoutSec)
          : "";
      return {
        content: [
          {
            type: "text",
            text: watchCommand
              ? `已恢复子代理 [${task.id}] [${task.engine.toUpperCase()}] ${task.name}，状态: ${task.status}\n请立即用 run_command（WaitMsBeforeAsync: 500）后台运行以下监听命令以实现原生完成唤醒：\n${watchCommand}`
              : `已恢复子代理 [${task.id}] [${task.engine.toUpperCase()}] ${task.name}，状态: ${task.status}（完成后将自动通知对话）`,
          },
        ],
        structuredContent: {
          viewType: "resume",
          task,
          tasks: [task],
          watchId,
          watchCommand,
          summary: snapshot.summary,
          settings: snapshot.settings,
          pendingNotifications: snapshot.pendingNotifications,
          deliveredNotificationIds: snapshot.deliveredNotificationIds,
          serverTime: snapshot.serverTime,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "cancel_worker",
    {
      title: "Cancel Worker",
      description:
        "Cancel a queued or running GPT/Claude subagent task (or all active tasks).",
      inputSchema: {
        taskId: z.string().optional().describe("Task ID to cancel"),
        all: z
          .boolean()
          .optional()
          .describe("Set true to cancel all queued and running tasks"),
      },
    },
    async (args) => {
      if (args.all) {
        const count = orchestrator.cancelAllActive();
        return {
          content: [{ type: "text", text: `已取消 ${count} 个活跃子代理任务。` }],
        };
      }
      if (!args.taskId) {
        return {
          isError: true,
          content: [
            { type: "text", text: "请提供 taskId 或设置 all=true。" },
          ],
        };
      }
      const ok = orchestrator.cancelTask(args.taskId);
      return {
        content: [
          {
            type: "text",
            text: ok
              ? `已取消任务 ${args.taskId}。`
              : `任务 ${args.taskId} 未在运行或不存在。`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "codex_env",
    {
      title: "Check Codex & Claude Environment",
      description:
        "Inspect local Codex CLI (ChatGPT Plus quota) and Claude backends (Antigravity CLI agy 5h/7d quota + Claude Code API status & daily USD spend), available models, and routing settings.",
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe("Force re-checking binaries and login status"),
      },
    },
    async (args) => {
      await orchestrator.getEnvironment(Boolean(args.refresh));
      const snapshot = await orchestrator.getSnapshot({ includeLogs: false });
      return {
        content: [{ type: "text", text: formatEnvSummaryText(snapshot) }],
        structuredContent: {
          environment: snapshot.environment,
          settings: snapshot.settings,
          summary: snapshot.summary,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // ---------------------------------------------------------------------------
  // App-only tools (used exclusively by the MCP App UI)
  // ---------------------------------------------------------------------------

  const APP_ONLY = { ui: { visibility: ["app"] } };

  server.registerTool(
    "app_state",
    {
      title: "App: Get Dashboard State",
      description: "Fetch live orchestrator state for UI polling.",
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      const snapshot = await orchestrator.getSnapshot({ includeLogs: true });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: withUiState(snapshot),
      };
    },
  );

  server.registerTool(
    "app_cancel",
    {
      title: "App: Cancel Task",
      description: "Cancel a task from the UI.",
      inputSchema: { taskId: z.string() },
      _meta: APP_ONLY,
    },
    async (args) => {
      orchestrator.cancelTask(args.taskId);
      const snapshot = await orchestrator.getSnapshot({ includeLogs: true });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: withUiState(snapshot),
      };
    },
  );

  server.registerTool(
    "app_retry",
    {
      title: "App: Retry Task",
      description: "Retry a failed/cancelled task from the UI.",
      inputSchema: { taskId: z.string() },
      _meta: APP_ONLY,
    },
    async (args) => {
      orchestrator.retryTask(args.taskId);
      const snapshot = await orchestrator.getSnapshot({ includeLogs: true });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: withUiState(snapshot),
      };
    },
  );

  server.registerTool(
    "app_dispatch",
    {
      title: "App: Dispatch Quick Task",
      description: "Dispatch a single GPT or Claude worker directly from the UI drawer.",
      inputSchema: {
        name: z.string(),
        prompt: z.string(),
        engine: z.enum(["auto", "codex", "claude"]).optional(),
        cwd: z.string().optional(),
        mode: z.enum(["read-only", "workspace-write", "review"]).optional(),
        worktree: z.boolean().optional(),
        model: z.string().optional(),
        effort: z
          .enum(["auto", "low", "medium", "high", "xhigh"])
          .optional(),
        steps: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      await orchestrator.dispatchBatch(
        [
          {
            name: args.name,
            prompt: args.prompt,
            engine: args.engine,
            cwd: args.cwd,
            mode: args.mode,
            worktree: args.worktree,
            model: args.model,
            effort: args.effort,
            steps: args.steps,
            role: "Manual Worker",
          },
        ],
        { respectQuota: false, notify: false },
      );
      const snapshot = await orchestrator.getSnapshot({ includeLogs: true });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: withUiState(snapshot),
      };
    },
  );

  server.registerTool(
    "app_settings",
    {
      title: "App: Update Settings",
      description: "Update concurrency, routing strategy, or budgets from the UI.",
      inputSchema: {
        maxConcurrency: z.number().min(1).max(6).optional(),
        defaultModel: z.string().optional(),
        defaultEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
        autoRetryOnRateLimit: z.boolean().optional(),
        autoOrchestrate: z.boolean().optional(),
        autoNotify: z.boolean().optional(),
        routingStrategy: z
          .enum(["cost-smart", "quality-first", "codex-only", "claude-only"])
          .optional(),
        claudeBackend: z.enum(["auto", "agy", "claude-cli"]).optional(),
        claudeDailyBudgetUsd: z.number().min(0).max(1000).optional(),
        claudeMaxTaskBudgetUsd: z.number().min(0).max(200).optional(),
        autoFallback: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      orchestrator.updateSettings(args);
      const snapshot = await orchestrator.getSnapshot({ includeLogs: true });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: withUiState(snapshot),
      };
    },
  );

  server.registerTool(
    "app_clear",
    {
      title: "App: Clear Finished Tasks",
      description: "Clear completed, failed, and cancelled tasks from the board.",
      inputSchema: {},
      _meta: APP_ONLY,
    },
    async () => {
      orchestrator.clearFinished();
      const snapshot = await orchestrator.getSnapshot({ includeLogs: true });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: withUiState(snapshot),
      };
    },
  );

  server.registerTool(
    "app_push",
    {
      title: "App: Configure and Test Mobile Push",
      description: "Read, save, or test iPhone push notifications (Bark / Webhook) from the Dashboard UI.",
      inputSchema: {
        op: z.enum(["get", "save", "test"]),
        enabled: z.boolean().optional(),
        channel: z.enum(["bark", "webhook"]).optional(),
        barkTarget: z.string().optional(),
        barkServerUrl: z.string().optional(),
        barkLevel: z.enum(["active", "timeSensitive", "passive", "critical"]).optional(),
        barkSound: z.string().optional(),
        barkGroup: z.string().optional(),
        barkIcon: z.string().optional(),
        webhookUrl: z.string().optional(),
        webhookAuthHeader: z.string().optional(),
        minDurationSec: z.number().min(0).max(3600).optional(),
        notifyOnError: z.boolean().optional(),
        notifyOnAskQuestion: z.boolean().optional(),
        cooldownSec: z.number().min(0).max(300).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      if (args.op === "get") {
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok: true,
            push: getPushSnapshot(dataDir),
          } as unknown as Record<string, unknown>,
        };
      }

      const patch: Partial<PushNotifyConfig> = {};
      if (args.enabled !== undefined) patch.enabled = args.enabled;
      if (args.channel !== undefined) patch.channel = args.channel;
      if (args.barkTarget !== undefined) patch.barkTarget = args.barkTarget;
      if (args.barkServerUrl !== undefined) patch.barkServerUrl = args.barkServerUrl;
      if (args.barkLevel !== undefined) patch.barkLevel = args.barkLevel;
      if (args.barkSound !== undefined) patch.barkSound = args.barkSound;
      if (args.barkGroup !== undefined) patch.barkGroup = args.barkGroup;
      if (args.barkIcon !== undefined) patch.barkIcon = args.barkIcon;
      if (args.webhookUrl !== undefined) patch.webhookUrl = args.webhookUrl;
      if (args.webhookAuthHeader !== undefined) {
        patch.webhookAuthHeader = args.webhookAuthHeader;
      }
      if (args.minDurationSec !== undefined) patch.minDurationSec = args.minDurationSec;
      if (args.notifyOnError !== undefined) patch.notifyOnError = args.notifyOnError;
      if (args.notifyOnAskQuestion !== undefined) {
        patch.notifyOnAskQuestion = args.notifyOnAskQuestion;
      }
      if (args.cooldownSec !== undefined) patch.cooldownSec = args.cooldownSec;

      if (args.op === "save") {
        savePushConfig(dataDir, patch);
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok: true,
            push: getPushSnapshot(dataDir),
          } as unknown as Record<string, unknown>,
        };
      }

      if (Object.keys(patch).length > 0) {
        savePushConfig(dataDir, patch);
      }
      const pushSnap = getPushSnapshot(dataDir);
      const cfg = pushSnap.config;
      if (!isPushConfigured(cfg)) {
        const msg =
          cfg.channel === "bark"
            ? "请先填写有效的 Bark Key 或完整推送链接"
            : "请先填写有效的 Webhook URL (http/https)";
        return {
          content: [{ type: "text", text: "not_configured" }],
          structuredContent: {
            ok: false,
            testResult: {
              ok: false,
              channel: cfg.channel,
              message: msg,
              elapsedMs: 0,
            },
            push: pushSnap,
          } as unknown as Record<string, unknown>,
        };
      }

      const res = await sendAndRecordPush(dataDir, cfg, {
        event: "test",
        title: "🔔 Antigravity 测试通知",
        subtitle: "AI Orchestrator · 推送已打通",
        body: "你的 iPhone 已成功绑定完成提醒，Antigravity 任务结束后将自动推送至此设备。",
        project: "AI Orchestrator",
        timestamp: Date.now(),
      });
      return {
        content: [{ type: "text", text: res.ok ? "ok" : "error" }],
        structuredContent: {
          ok: res.ok,
          testResult: res,
          push: getPushSnapshot(dataDir),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "app_notify",
    {
      title: "App: Claim or Ack Completion Notification",
      description:
        "Atomically claim, acknowledge, or release completion notifications for conversation wakeups.",
      inputSchema: {
        op: z.enum(["claim", "ack", "nack", "ack_task"]),
        id: z.string(),
        error: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      if (args.op === "claim") {
        const res = orchestrator.claimNotification(args.id);
        return {
          content: [{ type: "text", text: res.claimed ? "claimed" : "skipped" }],
          structuredContent: {
            ok: res.claimed,
            claimed: res.claimed,
            id: res.id,
            text: res.text,
            reason: res.reason,
            pendingNotifications: orchestrator.getPendingNotifications(),
            deliveredNotificationIds: orchestrator.getDeliveredNotificationIds(),
          } as unknown as Record<string, unknown>,
        };
      }
      if (args.op === "ack") {
        const ok = orchestrator.ackNotification(args.id, "ui");
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok,
            id: args.id,
            pendingNotifications: orchestrator.getPendingNotifications(),
            deliveredNotificationIds: orchestrator.getDeliveredNotificationIds(),
          } as unknown as Record<string, unknown>,
        };
      }
      if (args.op === "nack") {
        const ok = orchestrator.nackNotification(args.id, args.error);
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok,
            id: args.id,
            pendingNotifications: orchestrator.getPendingNotifications(),
            deliveredNotificationIds: orchestrator.getDeliveredNotificationIds(),
          } as unknown as Record<string, unknown>,
        };
      }
      const count = orchestrator.ackNotificationsForTask(args.id);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          ok: count > 0,
          id: args.id,
          pendingNotifications: orchestrator.getPendingNotifications(),
          deliveredNotificationIds: orchestrator.getDeliveredNotificationIds(),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerUuTools(server, uuManager, INLINE_URI);

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    uuManager.shutdown();
  };
  process.stdin.on("end", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[ai-orchestrator] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
