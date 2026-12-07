import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type {
  CodexTask,
  OrchestratorSettings,
  PendingNotificationView,
} from "../codex-runner.js";
import { icons } from "./icons.js";

interface InlinePayload {
  skippedDueToQuota?: boolean;
  dispatchedBatchId?: string;
  dispatchedTaskIds?: string[];
  batchTitle?: string;
  viewType?: string;
  task?: CodexTask;
  tasks?: CodexTask[];
  settings?: OrchestratorSettings;
  pendingNotifications?: PendingNotificationView[];
  deliveredNotificationIds?: string[];
  serverTime?: number;
  // UU Remote inline fields
  ok?: boolean;
  action?: string;
  deviceId?: string;
  session?: string;
  exitCode?: number | null;
  output?: string;
  error?: string;
  pending?: {
    id: string;
    deviceName?: string;
    reason?: string;
    dangerous?: boolean;
    command?: string;
  };
}

const app = new App({ name: "AI Orchestrator Inline", version: "2.0.0" }, {});

let payload: InlinePayload | null = null;
let ownedBatchId: string | null = null;
let ownedTaskIds: string[] = [];
let ownedTitle = "";
let expandedDetails = new Set<string>();
let pollTimer: number | null = null;
let pollInFlight = false;
let clockDriftMs = 0;
let canSendMessage = false;
let terminalReachedAt: number | null = null;
let lastNotifyError: string | null = null;
const notifyingIds = new Set<string>();

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(startedAt?: number, finishedAt?: number): string {
  if (!startedAt) return "等待中";
  const end = finishedAt ?? Date.now() + clockDriftMs;
  const sec = Math.max(0, Math.round((end - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function toFileUri(cwd: string, filePath: string): string {
  const abs = /^[a-zA-Z]:[\\/]|^\//.test(filePath)
    ? filePath
    : `${cwd.replace(/[\\/]+$/, "")}/${filePath}`;
  const normalized = abs.replace(/\\/g, "/");
  return normalized.startsWith("/")
    ? `file://${normalized}`
    : `file:///${normalized}`;
}

function isTerminal(status: CodexTask["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function getOwnedTasks(data: InlinePayload): CodexTask[] {
  const list = Array.isArray(data.tasks) ? data.tasks : data.task ? [data.task] : [];
  if (ownedTaskIds.length > 0) {
    const idSet = new Set(ownedTaskIds);
    const matched = list.filter((t) => idSet.has(t.id));
    if (matched.length > 0) return matched;
  }
  if (ownedBatchId) {
    const matched = list.filter((t) => t.batchId === ownedBatchId);
    if (matched.length > 0) return matched;
  }
  return list;
}

function matchesOwnedNotification(n: PendingNotificationView): boolean {
  if (ownedBatchId && n.batchId && n.batchId === ownedBatchId) return true;
  if (ownedTaskIds.length > 0) {
    const set = new Set(ownedTaskIds);
    return n.taskIds.some((id) => set.has(id));
  }
  return false;
}

function isOwnedNotificationDelivered(data: InlinePayload): boolean {
  const delivered = data.deliveredNotificationIds ?? [];
  if (ownedBatchId && delivered.includes(`batch:${ownedBatchId}`)) return true;
  if (ownedTaskIds.length > 0) {
    return delivered.some((id) =>
      ownedTaskIds.some((tid) => id.startsWith(`resume:${tid}:`)),
    );
  }
  return false;
}

function renderUuInline(data: InlinePayload): string {
  const statusBadge = data.pending
    ? `<span class="il-badge ${data.pending.dangerous ? "err" : "warn"}">${data.pending.dangerous ? "高危待批" : "待审批"}</span>`
    : data.ok
      ? `<span class="il-badge ok">${typeof data.exitCode === "number" ? `exit ${data.exitCode}` : "成功"}</span>`
      : `<span class="il-badge err">失败</span>`;

  const bodyText = data.pending
    ? data.pending.command || data.pending.reason || ""
    : data.error
      ? data.error
      : data.output
        ? data.output.slice(0, 500) + (data.output.length > 500 ? "\n..." : "")
        : "";

  return `
    <div class="il-card">
      <div class="il-head">
        <div class="il-head-left">
          <span class="il-engine codex">${icons.terminal(11)} UU</span>
          <span class="il-title">${esc(data.pending?.deviceName || data.deviceId || "远程终端")}</span>
          <span class="il-stat">${esc(data.action || "")} · ${esc(data.session || "orch-default")}</span>
        </div>
        <div class="il-head-right">${statusBadge}</div>
      </div>
      ${
        bodyText || data.pending
          ? `<div class="il-uu-body">
              ${bodyText ? `<pre class="il-preview">${esc(bodyText)}</pre>` : ""}
              ${
                data.pending
                  ? `<div class="il-uu-actions">
                      <button class="il-btn primary" data-uu-act="approve" data-pending-id="${esc(data.pending.id)}">${icons.check(11)} 批准</button>
                      ${
                        !data.pending.dangerous
                          ? `<button class="il-btn" data-uu-act="approve-allow" data-pending-id="${esc(data.pending.id)}">批准并加白名单</button>`
                          : ""
                      }
                      <button class="il-btn danger" data-uu-act="reject" data-pending-id="${esc(data.pending.id)}">${icons.x(11)} 拒绝</button>
                    </div>`
                  : ""
              }
            </div>`
          : ""
      }
    </div>
  `;
}

function renderTaskRow(t: CodexTask): string {
  const eng = t.engine === "claude" ? "Claude" : "GPT";
  const elapsed = formatDuration(t.startedAt, t.finishedAt);
  const detailsOpen = expandedDetails.has(t.id);
  const isActive = t.status === "running" || t.status === "queued";
  const subText = t.error ? t.error : t.phase;
  const preview = t.error
    ? t.error
    : t.finalMessage
      ? t.finalMessage.slice(0, 600) +
        (t.finalMessage.length > 600 ? "\n... (完整内容见右侧看板)" : "")
      : "";
  const hasDetails = t.changedFiles.length > 0 || Boolean(preview);

  return `
    <div class="il-task">
      <div class="il-task-top">
        <div class="il-task-left">
          <span class="il-dot ${t.status}"></span>
          <span class="il-engine ${t.engine}">${eng}</span>
          <span class="il-task-name">${esc(t.name)}</span>
          <span class="il-task-model">${t.engine === "claude" && t.claudeBackend ? `${t.claudeBackend === "agy" ? "AGY" : "API"} · ` : ""}${esc(t.model)}/${esc(t.effort)}</span>
        </div>
        <div class="il-task-right">
          ${isActive ? `<span>${t.progress}%</span>` : ""}
          <span data-timer-id="${esc(t.id)}">${elapsed}</span>
        </div>
      </div>
      ${
        isActive
          ? `<div class="il-bar">
               <div class="il-bar-fill ${t.status}" style="width:${t.progress}%"></div>
             </div>`
          : ""
      }
      <div class="il-task-sub">
        <span class="il-phase ${t.error ? "err" : ""}" title="${esc(subText)}">${esc(subText)}</span>
        ${
          hasDetails
            ? `<button class="il-btn link" data-action="toggle-detail" data-id="${esc(t.id)}">${detailsOpen ? `${icons.chevronDown(11)} 收起` : `${icons.chevronRight(11)} 详情`}</button>`
            : ""
        }
      </div>
      ${
        detailsOpen && hasDetails
          ? `<div class="il-details">
              ${
                t.changedFiles.length > 0
                  ? `<div class="il-chips">
                      ${t.changedFiles
                        .map(
                          (f) =>
                            `<button class="il-chip" data-action="open-file" data-cwd="${esc(t.worktreePath || t.cwd)}" data-file="${esc(f)}" title="${esc(f)}">${icons.file(11)} <span>${esc(f.split(/[\\/]/).pop() || f)}</span></button>`,
                        )
                        .join("")}
                    </div>`
                  : ""
              }
              ${preview ? `<pre class="il-preview">${esc(preview)}</pre>` : ""}
            </div>`
          : ""
      }
    </div>
  `;
}

function render(): void {
  const root = document.getElementById("root");
  if (!root) return;

  if (!payload) {
    root.innerHTML = `<div class="il-card"><div class="il-head"><span class="il-stat">正在初始化...</span></div></div>`;
    return;
  }

  if (payload.skippedDueToQuota) {
    root.innerHTML = `<div class="il-banner">双引擎额度暂不可用，已切回 Antigravity 原生执行。</div>`;
    return;
  }

  if (payload.deviceId && payload.action) {
    root.innerHTML = renderUuInline(payload);
    bindEvents();
    return;
  }

  const tasks = getOwnedTasks(payload);
  if (tasks.length === 0) {
    root.innerHTML = `<div class="il-card"><div class="il-head"><span class="il-stat">暂无关联子代理任务。</span></div></div>`;
    return;
  }

  const activeCount = tasks.filter(
    (t) => t.status === "running" || t.status === "queued",
  ).length;
  const completedCount = tasks.filter((t) => t.status === "completed").length;
  const failedCount = tasks.filter((t) => t.status === "failed").length;
  const allDone = activeCount === 0;
  const avgProgress = Math.round(
    tasks.reduce((sum, t) => sum + (t.progress ?? 0), 0) / tasks.length,
  );

  const minStart = tasks.reduce(
    (min, t) => (t.startedAt && t.startedAt < min ? t.startedAt : min),
    Infinity,
  );
  const maxFinish = allDone
    ? tasks.reduce(
        (max, t) => (t.finishedAt && t.finishedAt > max ? t.finishedAt : max),
        0,
      )
    : undefined;
  const totalElapsed = Number.isFinite(minStart)
    ? formatDuration(minStart, maxFinish || undefined)
    : "等待中";
  const totalCost = tasks.reduce((s, t) => s + (t.costUsd ?? 0), 0);

  const headDotStatus =
    activeCount > 0 ? "running" : failedCount > 0 ? "failed" : "completed";
  const titleText =
    ownedTitle ||
    (tasks.length === 1 ? tasks[0].name : `并行子代理 (${tasks.length})`);
  const summaryLabel =
    activeCount > 0
      ? `运行中 ${activeCount}/${tasks.length}`
      : failedCount > 0
        ? `完成 ${completedCount}/${tasks.length} · 失败 ${failedCount}`
        : `已完成 ${completedCount}/${tasks.length}`;

  const delivered = isOwnedNotificationDelivered(payload);
  const autoNotifyEnabled = payload.settings?.autoNotify !== false;
  const notifyBadge = delivered
    ? `<span class="il-badge ok">${icons.check(10)} 已通知对话</span>`
    : autoNotifyEnabled && canSendMessage && activeCount > 0
      ? `<span class="il-badge">自动通知</span>`
      : "";

  const actionBtn =
    activeCount > 0
      ? `<button class="il-btn danger" data-action="stop-all">${icons.stop(10)} 停止</button>`
      : !delivered && canSendMessage
        ? `<button class="il-btn primary" data-action="notify-now" title="${esc(lastNotifyError || "手动通知指挥官读取结果")}">${icons.send(10)} 发给指挥官</button>`
        : "";

  root.innerHTML = `
    <div class="il-card">
      <div class="il-head">
        <div class="il-head-left">
          <span class="il-dot ${headDotStatus}"></span>
          <span class="il-title">${esc(titleText)}</span>
          <span class="il-stat">${summaryLabel}</span>
          ${notifyBadge}
        </div>
        <div class="il-head-right">
          <span class="il-stat">${totalElapsed}${totalCost > 0 ? ` · $${totalCost.toFixed(4)}` : ""}</span>
          ${actionBtn}
        </div>
      </div>
      ${
        activeCount > 0
          ? `<div class="il-batch-bar"><div class="il-batch-fill running" style="width:${avgProgress}%"></div></div>`
          : ""
      }
      <div class="il-tasks">
        ${tasks.map(renderTaskRow).join("")}
      </div>
    </div>
  `;
  bindEvents();
}

function bindEvents(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const action = btn.dataset.action;
      const id = btn.dataset.id || "";
      if (action === "toggle-detail") {
        if (expandedDetails.has(id)) expandedDetails.delete(id);
        else expandedDetails.add(id);
        render();
      } else if (action === "open-file") {
        const cwd = btn.dataset.cwd || "";
        const file = btn.dataset.file || "";
        const uri = toFileUri(cwd, file);
        try {
          await app.request(
            {
              method: "com.google.antigravity/toggle-aux-pane",
              params: { tabType: "fileView", uri },
            },
            z.object({ isError: z.boolean().optional() }).passthrough(),
          );
        } catch {
          // Ignore unsupported host surface
        }
      } else if (action === "stop-all") {
        const tasks = payload ? getOwnedTasks(payload) : [];
        for (const t of tasks) {
          if (t.status === "running" || t.status === "queued") {
            await callTool("app_cancel", { taskId: t.id });
          }
        }
      } else if (action === "notify-now") {
        if (!canSendMessage || !payload) return;
        const tasks = getOwnedTasks(payload);
        if (tasks.length === 0) return;
        const filterHint = ownedBatchId
          ? `batchId: "${ownedBatchId}"`
          : `taskIds: ${JSON.stringify(tasks.map((t) => t.id))}`;
        const text = `[AI Orchestrator] 子代理任务已结束（${tasks.length} 项），请调用 \`workers_status\`（${filterHint}）获取完整结果并向用户简洁汇报。`;
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text }],
        });
        if (!res?.isError) {
          for (const t of tasks) {
            await callTool("app_notify", { op: "ack_task", id: t.id });
          }
          await pollOnce();
        }
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-uu-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const act = btn.dataset.uuAct;
      const pendingId = btn.dataset.pendingId;
      if (!pendingId) return;
      const op =
        act === "approve" || act === "approve-allow" ? "approve" : "reject";
      const args: Record<string, unknown> = { op, pendingId };
      if (act === "approve-allow") args.alsoAllowDevice = true;
      const res = await app.callServerTool({ name: "app_uu_act", arguments: args });
      if (res?.structuredContent && payload) {
        const sc = res.structuredContent as { ok?: boolean; message?: string };
        payload = {
          ...payload,
          ok: Boolean(sc.ok),
          pending: undefined,
          output: sc.message || (op === "approve" ? "已批准执行" : "已拒绝"),
        };
        render();
      }
    });
  });
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  if (pollInFlight && name === "app_state") return undefined;
  if (name === "app_state") pollInFlight = true;
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.structuredContent) {
      const sc = res.structuredContent as Record<string, unknown>;
      if (name === "app_state" || name === "app_cancel") {
        applyPayload(sc as InlinePayload);
      }
      return sc;
    }
  } catch {
    // Ignore transient poll errors
  } finally {
    if (name === "app_state") pollInFlight = false;
  }
  return undefined;
}

async function drainOwnedNotifications(data: InlinePayload): Promise<void> {
  if (!canSendMessage) return;
  if (data.settings?.autoNotify === false) return;
  const pending = data.pendingNotifications ?? [];
  for (const n of pending) {
    if (!matchesOwnedNotification(n)) continue;
    if (notifyingIds.has(n.id)) continue;
    notifyingIds.add(n.id);
    try {
      const claimed = (await callTool("app_notify", {
        op: "claim",
        id: n.id,
      })) as { claimed?: boolean; text?: string } | undefined;
      if (!claimed?.claimed || !claimed.text) continue;

      let sentOk = false;
      let sendErr: string | undefined;
      try {
        const res = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: claimed.text }],
        });
        sentOk = !res?.isError;
        if (!sentOk) {
          sendErr = "host returned isError from app.sendMessage";
        }
      } catch (err) {
        sentOk = false;
        sendErr = err instanceof Error ? err.message : String(err);
      }

      if (sentOk) {
        lastNotifyError = null;
      } else if (sendErr) {
        lastNotifyError = sendErr;
      }

      await callTool("app_notify", {
        op: sentOk ? "ack" : "nack",
        id: n.id,
        ...(sendErr ? { error: sendErr } : {}),
      });
      if (sentOk && payload) {
        const curDelivered = payload.deliveredNotificationIds ?? [];
        if (!curDelivered.includes(n.id)) {
          payload = {
            ...payload,
            deliveredNotificationIds: [...curDelivered, n.id],
            pendingNotifications: (payload.pendingNotifications ?? []).filter(
              (x) => x.id !== n.id,
            ),
          };
          render();
        }
      } else if (!sentOk) {
        render();
      }
    } finally {
      notifyingIds.delete(n.id);
    }
  }
}

function shouldKeepPolling(data: InlinePayload): boolean {
  if (data.skippedDueToQuota) return false;
  if (data.deviceId && data.action) return false;
  const tasks = getOwnedTasks(data);
  if (tasks.length === 0) return false;
  const anyActive = tasks.some((t) => !isTerminal(t.status));
  if (anyActive) {
    terminalReachedAt = null;
    return true;
  }
  if (terminalReachedAt === null) {
    terminalReachedAt = Date.now();
  }
  const autoNotify = data.settings?.autoNotify !== false;
  const delivered = isOwnedNotificationDelivered(data);
  if (autoNotify && canSendMessage && !delivered) {
    return Date.now() - terminalReachedAt < 60_000;
  }
  return false;
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!payload || !shouldKeepPolling(payload)) return;
  const delay = document.hidden ? 4000 : 1200;
  pollTimer = window.setTimeout(() => {
    void pollOnce();
  }, delay);
}

async function pollOnce(): Promise<void> {
  if (!payload || !shouldKeepPolling(payload)) return;
  await callTool("app_state", {});
  scheduleNextPoll();
}

function applyPayload(next: InlinePayload): void {
  if (!next) return;
  if (typeof next.serverTime === "number") {
    clockDriftMs = next.serverTime - Date.now();
  }
  if (next.dispatchedBatchId) {
    ownedBatchId = next.dispatchedBatchId;
  }
  if (Array.isArray(next.dispatchedTaskIds) && next.dispatchedTaskIds.length > 0) {
    ownedTaskIds = next.dispatchedTaskIds;
  } else if (next.task?.id && ownedTaskIds.length === 0 && !ownedBatchId) {
    ownedTaskIds = [next.task.id];
  }
  if (next.batchTitle) {
    ownedTitle = next.batchTitle;
  }
  payload = next;
  render();
  void drainOwnedNotifications(next);
  scheduleNextPoll();
}

function tickTimers(): void {
  if (!payload) return;
  const tasks = getOwnedTasks(payload);
  for (const t of tasks) {
    if (t.status !== "running") continue;
    document
      .querySelectorAll<HTMLElement>(`[data-timer-id="${CSS.escape(t.id)}"]`)
      .forEach((el) => {
        el.textContent = formatDuration(t.startedAt, t.finishedAt);
      });
  }
}

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applyPayload(result.structuredContent as InlinePayload);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init(): Promise<void> {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  canSendMessage = Boolean(app.getHostCapabilities()?.message);

  if (payload) {
    render();
    void drainOwnedNotifications(payload);
    if (shouldKeepPolling(payload)) {
      void pollOnce();
    }
  }
  window.setInterval(tickTimers, 1000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && payload && shouldKeepPolling(payload)) {
      void pollOnce();
    }
  });
}

void init();
