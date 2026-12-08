import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type {
  ClaudeBackend,
  CodexTask,
  DashboardSnapshot,
  RoutingStrategy,
} from "../codex-runner.js";
import type { UuShell, UuSnapshot } from "../uu/types.js";
import type {
  BarkLevel,
  PushChannel,
  PushEventKind,
  PushNotifyConfig,
  PushSendResult,
  PushSnapshot,
} from "../push-notify.js";
import { icons } from "./icons.js";
import {
  renderRemoteSettingsSheet,
  renderRemoteSidebarBody,
  renderRemoteStage,
} from "./remote-view.js";

type DashboardSnapshotWithUu = DashboardSnapshot & {
  uu?: UuSnapshot;
  push?: PushSnapshot;
};

interface ComposeDraft {
  name: string;
  cwd: string;
  prompt: string;
  steps: string;
  engine: "auto" | "codex" | "claude";
  model: string;
  effort: "auto" | "low" | "medium" | "high" | "xhigh";
  mode: "read-only" | "workspace-write" | "review";
  worktree: boolean;
}

const app = new App({ name: "AI Orchestrator", version: "2.0.0" }, {});

let snapshot: DashboardSnapshotWithUu | null = null;
let selectedTaskId: string | null = null;
let composeNewMode = false;
let viewMode: "tasks" | "remote" = "tasks";
let selectedUuDeviceId: string | null = null;
let selectedUuSession = "orch-pwsh";
let uuBusy = false;
let uuAliasEditing = false;
let uuExpandedJobId: string | null = null;
let uuExpandedJobOutput = "";
let uuAuditExpanded: boolean | undefined = undefined;

function defaultSessionForPlatform(platform?: string): string {
  const p = (platform || "").toLowerCase();
  if (p.includes("mac") || p.includes("darwin")) return "orch-zsh";
  if (p.includes("linux")) return "orch-bash";
  return "orch-pwsh";
}
let filterTab: "all" | "active" | "done" = "all";
let settingsOpen = false;
let advancedComposeOpen = false;
let composeDraft: ComposeDraft = {
  name: "",
  cwd: "",
  prompt: "",
  steps: "",
  engine: "auto",
  model: "",
  effort: "auto",
  mode: "read-only",
  worktree: false,
};
let expandedSteps = new Set<string>();
let collapsedSteps = new Set<string>();
let expandedPrompts = new Set<string>();
let pollInFlight = false;
let pollTimer: number | null = null;
let clockDriftMs = 0;
let canSendMessage = false;
const notifyingIds = new Set<string>();
let pushDraft: PushNotifyConfig | null = null;
let pushDraftDirty = false;
let pushExpanded = false;
let pushBusy = false;
let pushTestFeedback: { ok: boolean; text: string } | null = null;

function defaultPushConfig(): PushNotifyConfig {
  return {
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
}

function getActivePushDraft(): PushNotifyConfig {
  if (pushDraft) return pushDraft;
  const base = snapshot?.push?.config ?? defaultPushConfig();
  pushDraft = { ...base };
  return pushDraft;
}

function isDraftPushConfigured(draft: PushNotifyConfig): boolean {
  if (draft.channel === "webhook") {
    return /^https?:\/\/\S+/i.test(draft.webhookUrl.trim());
  }
  return draft.barkTarget.trim().length > 0;
}

function syncPushDraftFromDom(): void {
  const draft = getActivePushDraft();
  const barkTargetEl = document.getElementById("pushBarkTarget") as HTMLInputElement | null;
  if (barkTargetEl) draft.barkTarget = barkTargetEl.value;
  const barkLevelEl = document.getElementById("pushBarkLevel") as HTMLSelectElement | null;
  if (barkLevelEl) draft.barkLevel = barkLevelEl.value as BarkLevel;
  const barkSoundEl = document.getElementById("pushBarkSound") as HTMLSelectElement | null;
  if (barkSoundEl) draft.barkSound = barkSoundEl.value;
  const barkGroupEl = document.getElementById("pushBarkGroup") as HTMLInputElement | null;
  if (barkGroupEl) draft.barkGroup = barkGroupEl.value;
  const webhookUrlEl = document.getElementById("pushWebhookUrl") as HTMLInputElement | null;
  if (webhookUrlEl) draft.webhookUrl = webhookUrlEl.value;
  const webhookAuthEl = document.getElementById("pushWebhookAuth") as HTMLInputElement | null;
  if (webhookAuthEl) draft.webhookAuthHeader = webhookAuthEl.value;
  const minDurEl = document.getElementById("pushMinDuration") as HTMLSelectElement | null;
  if (minDurEl) {
    const val = Number(minDurEl.value);
    if (Number.isFinite(val)) draft.minDurationSec = val;
  }
}

function closeSettingsSheet(): void {
  settingsOpen = false;
  pushDraftDirty = false;
  pushDraft = null;
  pushTestFeedback = null;
  pushExpanded = false;
}

function formatRelativePushTime(ts: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec}秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function pushEventLabel(ev: PushEventKind): string {
  switch (ev) {
    case "task_completed":
      return "任务完成";
    case "task_error":
      return "异常提醒";
    case "ask_question":
      return "等待选择";
    case "test":
      return "测试通知";
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderMarkdown(raw: string): string {
  const codeBlocks: string[] = [];
  let text = raw.replace(
    /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g,
    (_m, _lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code>${escapeHtml(String(code).trimEnd())}</code></pre>`);
      return `@@CODEBLOCK_${idx}@@`;
    },
  );

  text = escapeHtml(text);
  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");

  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inList = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^@@CODEBLOCK_(\d+)@@$/.test(trimmed)) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      const idx = Number(trimmed.match(/\d+/)?.[0] ?? 0);
      out.push(codeBlocks[idx] ?? "");
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${hMatch[2]}</h${lvl}>`);
      continue;
    }
    const liMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (liMatch) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${liMatch[1]}</li>`);
      continue;
    }
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
    if (trimmed === "") {
      out.push("");
    } else {
      out.push(`<p>${line}</p>`);
    }
  }
  if (inList) out.push("</ul>");

  return out.join("\n").replace(/@@CODEBLOCK_(\d+)@@/g, (_m, n) => codeBlocks[Number(n)] ?? "");
}

function formatDuration(startedAt?: number, finishedAt?: number): string {
  if (!startedAt) return "等待中";
  const end = finishedAt ?? Date.now() + clockDriftMs;
  const sec = Math.max(0, Math.round((end - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatReset(ts: number | null, withDate = false): string {
  if (!ts) return "未知";
  const d = new Date(ts * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (!withDate) return `${hh}:${mm}`;
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hh}:${mm}`;
}

function statusLabel(status: CodexTask["status"]): string {
  switch (status) {
    case "queued":
      return "排队中";
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
  }
}

function strategyLabel(strategy: RoutingStrategy): string {
  switch (strategy) {
    case "cost-smart":
      return "省钱优先";
    case "quality-first":
      return "质量优先";
    case "codex-only":
      return "仅 GPT";
    case "claude-only":
      return "仅 Claude";
  }
}

function stepKindTag(kind: string): string {
  switch (kind) {
    case "command":
      return "CMD";
    case "file":
      return "FILE";
    case "reasoning":
      return "THINK";
    case "error":
      return "ERR";
    case "route":
      return "ROUTE";
    default:
      return "INFO";
  }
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

function filteredTasks(tasks: CodexTask[]): CodexTask[] {
  if (filterTab === "active") {
    return tasks.filter((t) => t.status === "running" || t.status === "queued");
  }
  if (filterTab === "done") {
    return tasks.filter(
      (t) =>
        t.status === "completed" ||
        t.status === "failed" ||
        t.status === "cancelled",
    );
  }
  return tasks;
}

function isStepsExpanded(t: CodexTask): boolean {
  if (expandedSteps.has(t.id)) return true;
  if (collapsedSteps.has(t.id)) return false;
  return t.status === "running" || t.status === "failed";
}

function syncComposeDraftFromDom(): void {
  const promptEl = document.getElementById("qPrompt") as HTMLTextAreaElement | null;
  if (!promptEl) return;
  composeDraft.prompt = promptEl.value;
  const nameEl = document.getElementById("qName") as HTMLInputElement | null;
  if (nameEl) composeDraft.name = nameEl.value;
  const cwdEl = document.getElementById("qCwd") as HTMLInputElement | null;
  if (cwdEl) composeDraft.cwd = cwdEl.value;
  const stepsEl = document.getElementById("qSteps") as HTMLInputElement | null;
  if (stepsEl) composeDraft.steps = stepsEl.value;
  const engineEl = document.getElementById("qEngine") as HTMLSelectElement | null;
  if (engineEl) composeDraft.engine = engineEl.value as ComposeDraft["engine"];
  const modelEl = document.getElementById("qModel") as HTMLSelectElement | null;
  if (modelEl) composeDraft.model = modelEl.value;
  const effortEl = document.getElementById("qEffort") as HTMLSelectElement | null;
  if (effortEl) composeDraft.effort = effortEl.value as ComposeDraft["effort"];
  const modeEl = document.getElementById("qMode") as HTMLSelectElement | null;
  if (modeEl) composeDraft.mode = modeEl.value as ComposeDraft["mode"];
  const worktreeEl = document.getElementById("qWorktree") as HTMLInputElement | null;
  if (worktreeEl) composeDraft.worktree = worktreeEl.checked;
}

function renderSidebarThread(t: CodexTask): string {
  const isActive = !composeNewMode && t.id === selectedTaskId;
  const isRunning = t.status === "running" || t.status === "queued";
  const elapsed = formatDuration(t.startedAt, t.finishedAt);
  const eng = t.engine === "claude" ? "Claude" : "GPT";
  const costStr = typeof t.costUsd === "number" && t.costUsd > 0 ? ` · $${t.costUsd.toFixed(2)}` : "";

  return `
    <button class="thread-item ${isActive ? "active" : ""}" data-select-id="${escapeHtml(t.id)}">
      <div class="thread-top">
        <div class="thread-name-wrap">
          <span class="dot ${t.status}"></span>
          <span class="thread-title">${escapeHtml(t.name)}</span>
        </div>
        ${isRunning ? `<span class="thread-pct-inline">${t.progress}%</span>` : ""}
        <span class="engine-badge ${t.engine}">${eng}</span>
      </div>
      ${
        isRunning
          ? `<div class="thread-phase">${escapeHtml(t.phase || statusLabel(t.status))}</div>
             <div class="mini-bar"><div class="mini-bar-fill ${t.status}" style="width:${t.progress}%"></div></div>`
          : ""
      }
      <div class="thread-meta">
        <span>${escapeHtml(t.model)}</span>
        <span data-timer-id="${escapeHtml(t.id)}">${elapsed}${costStr}</span>
      </div>
    </button>
  `;
}

function renderSidebar(snap: DashboardSnapshotWithUu): string {
  const { environment, summary, tasks, uu } = snap;
  const pendingCount = uu?.pending?.length ?? 0;

  const topHtml = `
    <div class="sidebar-top">
      <div class="brand-row">
        <div class="brand-title">
          ${icons.brandMark(16)}
          <span class="brand-label">AI Orchestrator</span>
        </div>
        <div class="brand-actions-narrow">
          <button class="icon-btn ${settingsOpen ? "active" : ""}" data-open-settings title="调度设置与配额">${icons.settings(14)}</button>
          <button class="icon-btn bordered ${composeNewMode && viewMode === "tasks" ? "active" : ""}" data-new-thread title="新建子代理任务">${icons.plus(14)}</button>
        </div>
        <button class="btn brand-new-wide ${composeNewMode && viewMode === "tasks" ? "active-ghost" : ""}" data-new-thread style="padding:3px 9px">${icons.plus(12)} 新建</button>
      </div>
      <div class="mode-switch">
        <button class="mode-tab ${viewMode === "tasks" ? "active" : ""}" data-view-mode="tasks">
          <span>任务</span>
          <span class="mode-count">${summary.total}</span>
        </button>
        <button class="mode-tab ${viewMode === "remote" ? "active" : ""}" data-view-mode="remote">
          <span>远程</span>
          ${pendingCount > 0 ? `<span class="pending-badge">${pendingCount}</span>` : ""}
        </button>
      </div>
    </div>
  `;

  if (viewMode === "remote") {
    return `
      <aside class="sidebar">
        ${topHtml}
        ${renderRemoteSidebarBody(uu, selectedUuDeviceId, selectedUuSession)}
      </aside>
    `;
  }

  const visible = filteredTasks(tasks);
  const activeList = visible.filter(
    (t) => t.status === "running" || t.status === "queued",
  );
  const historyList = visible.filter(
    (t) => t.status !== "running" && t.status !== "queued",
  );

  const q = environment.quota;
  const claude = environment.claude;
  const gptRem = q?.primary?.remainingPercent;
  const gptDot = !environment.loggedIn
    ? "warn"
    : typeof gptRem === "number" && gptRem < 20
      ? "err"
      : "ok";
  const claudeDot = claude?.canAutoUse ? "ok" : "warn";
  const agyRem =
    claude?.agy?.quota?.primary?.remainingPercent ??
    claude?.agy?.quota?.effectiveRemainingPct;
  const claudeFooterLabel =
    claude?.activeBackend === "agy"
      ? `Claude ${typeof agyRem === "number" ? `${agyRem}%` : "AGY"}`
      : `Claude ${claude ? `$${claude.dailyCostUsd.toFixed(2)}` : "-"}`;
  const claudeFooterTitle =
    claude?.activeBackend === "agy"
      ? "Antigravity Claude 剩余额度"
      : "Claude API 今日花费";

  return `
    <aside class="sidebar">
      ${topHtml}

      <div class="filter-bar">
        <button class="filter-tab ${filterTab === "all" ? "active" : ""}" data-filter="all">全部 (${summary.total})</button>
        <button class="filter-tab ${filterTab === "active" ? "active" : ""}" data-filter="active">运行 (${summary.running + summary.queued})</button>
        <button class="filter-tab ${filterTab === "done" ? "active" : ""}" data-filter="done">历史 (${summary.completed + summary.failed + summary.cancelled})</button>
      </div>

      <div class="thread-list">
        ${
          visible.length === 0
            ? `<div class="thread-empty">暂无任务会话</div>`
            : `${
                activeList.length > 0
                  ? `<div class="thread-group-label"><span>活跃中 (${activeList.length})</span></div>${activeList.map(renderSidebarThread).join("")}`
                  : ""
              }${
                historyList.length > 0
                  ? `<div class="thread-group-label"><span>历史 (${historyList.length})</span></div>${historyList.map(renderSidebarThread).join("")}`
                  : ""
              }`
        }
      </div>

      <div class="sidebar-footer">
        <div class="footer-health">
          <span class="footer-stat" title="GPT Plus 状态">
            <span class="dot ${gptDot}"></span>
            <span>GPT ${typeof gptRem === "number" ? `${gptRem}%` : environment.loggedIn ? "在线" : "离线"}</span>
          </span>
          <span class="footer-stat" title="${claudeFooterTitle}">
            <span class="dot ${claudeDot}"></span>
            <span>${claudeFooterLabel}</span>
          </span>
        </div>
        <button class="icon-btn ${settingsOpen ? "active" : ""}" data-open-settings title="调度策略与配额设置">${icons.settings(14)}</button>
      </div>
    </aside>
  `;
}

function renderPushSettingsSection(snap: DashboardSnapshotWithUu): string {
  const draft = getActivePushDraft();
  const configured = isDraftPushConfigured(draft);
  const pillCls = draft.enabled ? (configured ? "ok" : "warn") : "";
  const pillText = draft.enabled
    ? draft.channel === "bark"
      ? "已开启 · Bark"
      : "已开启 · Webhook"
    : "未开启";

  const minPresets = [
    [0, "每次回复都提醒"],
    [5, "超过 5 秒"],
    [15, "超过 15 秒 (推荐)"],
    [30, "超过 30 秒"],
    [60, "超过 60 秒"],
    [120, "超过 2 分钟"],
    [300, "超过 5 分钟"],
  ] as const;
  const hasPreset = minPresets.some(([v]) => v === draft.minDurationSec);

  const barkSounds = [
    ["", "默认铃声"],
    ["bell", "bell (清脆)"],
    ["glass", "glass (玻璃)"],
    ["minuet", "minuet (小步舞曲)"],
    ["birdsong", "birdsong (鸟鸣)"],
    ["chime", "chime (风铃)"],
    ["electronic", "electronic (电子)"],
    ["newmail", "newmail (新邮件)"],
    ["typewriters", "typewriters (打字机)"],
    ["silence", "silence (静音)"],
  ] as const;
  const hasSoundPreset = barkSounds.some(([v]) => v === draft.barkSound);

  const status = snap.push?.status;
  let feedbackHtml = "";
  if (pushTestFeedback) {
    feedbackHtml = `<div class="push-feedback ${pushTestFeedback.ok ? "ok" : "err"}">${escapeHtml(pushTestFeedback.text)}</div>`;
  } else if (status) {
    const label = pushEventLabel(status.event);
    const ago = formatRelativePushTime(status.sentAt);
    const detail = status.ok
      ? `${label}已送达 (${ago}, ${status.elapsedMs}ms)`
      : `${label}失败 (${ago})：${status.message}`;
    feedbackHtml = `<div class="push-feedback ${status.ok ? "ok" : "err"}">${escapeHtml(detail)}</div>`;
  }

  const cardHtml =
    draft.enabled || pushExpanded
      ? `
        <div class="push-card">
          <div class="seg-group">
            <button class="seg-btn ${draft.channel === "bark" ? "active" : ""}" data-push-channel="bark">Bark (iOS 推荐)</button>
            <button class="seg-btn ${draft.channel === "webhook" ? "active" : ""}" data-push-channel="webhook">自定义 Webhook</button>
          </div>
          ${
            draft.channel === "bark"
              ? `
                <div class="push-field">
                  <label class="push-field-label" for="pushBarkTarget">Bark Key / 推送链接</label>
                  <input id="pushBarkTarget" class="input-compact" type="text" placeholder="粘贴 Bark Key 或完整链接，如 https://api.day.app/xxx" value="${escapeHtml(draft.barkTarget)}" />
                  <div class="push-hint">App Store 安装免费开源 Bark，打开后直接复制首页链接粘贴即可，也支持自建服务器 URL。</div>
                </div>
                <div class="push-grid-2">
                  <div class="push-field">
                    <label class="push-field-label" for="pushBarkLevel">通知级别</label>
                    <select id="pushBarkLevel" class="select-compact">
                      ${(
                        [
                          ["timeSensitive", "时效性通知 (推荐)"],
                          ["active", "普通提醒"],
                          ["passive", "静默通知"],
                          ["critical", "重要警告"],
                        ] as const
                      )
                        .map(
                          ([val, label]) =>
                            `<option value="${val}" ${draft.barkLevel === val ? "selected" : ""}>${label}</option>`,
                        )
                        .join("")}
                    </select>
                  </div>
                  <div class="push-field">
                    <label class="push-field-label" for="pushBarkSound">提示铃声</label>
                    <select id="pushBarkSound" class="select-compact">
                      ${barkSounds
                        .map(
                          ([val, label]) =>
                            `<option value="${val}" ${draft.barkSound === val ? "selected" : ""}>${label}</option>`,
                        )
                        .join("")}
                      ${
                        !hasSoundPreset && draft.barkSound
                          ? `<option value="${escapeHtml(draft.barkSound)}" selected>${escapeHtml(draft.barkSound)}</option>`
                          : ""
                      }
                    </select>
                  </div>
                </div>
                <div class="push-field">
                  <label class="push-field-label" for="pushBarkGroup">通知分组</label>
                  <input id="pushBarkGroup" class="input-compact" type="text" placeholder="Antigravity" value="${escapeHtml(draft.barkGroup)}" />
                </div>
              `
              : `
                <div class="push-field">
                  <label class="push-field-label" for="pushWebhookUrl">Webhook URL</label>
                  <input id="pushWebhookUrl" class="input-compact" type="url" placeholder="https://example.com/webhook" value="${escapeHtml(draft.webhookUrl)}" />
                </div>
                <div class="push-field">
                  <label class="push-field-label" for="pushWebhookAuth">Authorization Header</label>
                  <input id="pushWebhookAuth" class="input-compact" type="password" placeholder="Authorization Header（可选，如 Bearer xxx）" value="${escapeHtml(draft.webhookAuthHeader)}" />
                </div>
              `
          }
          <div class="setting-row" style="padding:2px 0">
            <div class="setting-label">
              <strong>最短耗时阈值</strong>
              <span>避免简单秒回问答刷屏</span>
            </div>
            <select id="pushMinDuration" class="select-compact">
              ${minPresets
                .map(
                  ([val, label]) =>
                    `<option value="${val}" ${draft.minDurationSec === val ? "selected" : ""}>${label}</option>`,
                )
                .join("")}
              ${
                !hasPreset
                  ? `<option value="${draft.minDurationSec}" selected>超过 ${draft.minDurationSec} 秒</option>`
                  : ""
              }
            </select>
          </div>
          <div class="setting-row" style="padding:2px 0">
            <div class="setting-label">
              <strong>异常 / 超限立即提醒</strong>
              <span>出错或触达上限时不受耗时限制</span>
            </div>
            <button id="pushNotifyErrorBtn" class="switch ${draft.notifyOnError ? "on" : ""}" role="switch" aria-checked="${draft.notifyOnError}">
              <span class="switch-thumb"></span>
            </button>
          </div>
          <div class="setting-row" style="padding:2px 0">
            <div class="setting-label">
              <strong>等待确认时提醒</strong>
              <span>调用 ask_question 等你做选择时推送</span>
            </div>
            <button id="pushNotifyAskBtn" class="switch ${draft.notifyOnAskQuestion ? "on" : ""}" role="switch" aria-checked="${draft.notifyOnAskQuestion}">
              <span class="switch-thumb"></span>
            </button>
          </div>
          <div class="push-actions">
            <button id="pushSaveBtn" class="btn primary" ${pushBusy ? "disabled" : ""}>保存配置</button>
            <button id="pushTestBtn" class="btn" ${pushBusy ? "disabled" : ""}>${pushBusy ? "发送中..." : "发送测试通知"}</button>
          </div>
          ${feedbackHtml}
        </div>
      `
      : "";

  return `
    <div class="sheet-section">
      <div class="push-section-head">
        <div class="sheet-section-title push-section-title">${icons.bell(13)} iPhone 完成提醒</div>
        <span class="push-pill ${pillCls}">${pillText}</span>
      </div>
      <div class="setting-row">
        <div class="setting-label">
          <strong>任务完成通知手机</strong>
          <span>Antigravity 完成、出错或等你选择时推送</span>
        </div>
        <button id="pushEnabledBtn" class="switch ${draft.enabled ? "on" : ""}" role="switch" aria-checked="${draft.enabled}">
          <span class="switch-thumb"></span>
        </button>
      </div>
      ${cardHtml}
    </div>
  `;
}

function renderSettingsSheet(snap: DashboardSnapshotWithUu): string {
  const { environment, settings, summary } = snap;
  const q = environment.quota;
  const claude = environment.claude;
  const barCls = (rem: number) => (rem >= 50 ? "ok" : rem >= 20 ? "warn" : "err");
  const claudePct =
    claude && claude.dailyBudgetUsd > 0
      ? Math.min(100, Math.round((claude.dailyCostUsd / claude.dailyBudgetUsd) * 100))
      : 0;
  const doneCount = summary.completed + summary.failed + summary.cancelled;

  const bodyHtml =
    viewMode === "remote"
      ? renderRemoteSettingsSheet(snap.uu)
      : `
        <div class="sheet-section">
          <div class="sheet-section-title">双引擎配额与可用性</div>
          <div class="quota-meter">
            <div class="quota-meter-head">
              <span style="display:inline-flex;align-items:center;gap:6px">
                <span class="dot ${environment.loggedIn ? "ok" : "warn"}"></span>
                <strong>GPT Plus (Codex)</strong>
              </span>
              <span style="color:var(--cx-muted)">${environment.loggedIn ? "已登录" : "未登录"}</span>
            </div>
            ${
              q?.primary
                ? `<div class="quota-meter-head" style="font-size:11px;color:var(--cx-muted);margin-top:2px">
                     <span>5 小时窗口 · 重置 ${formatReset(q.primary.resetsAt)}</span>
                     <strong style="color:var(--cx-fg)">${q.primary.remainingPercent}%</strong>
                   </div>
                   <div class="quota-track"><div class="quota-fill ${barCls(q.primary.remainingPercent)}" style="width:${q.primary.remainingPercent}%"></div></div>`
                : ""
            }
            ${
              q?.secondary
                ? `<div class="quota-meter-head" style="font-size:11px;color:var(--cx-muted);margin-top:4px">
                     <span>7 天窗口 · 重置 ${formatReset(q.secondary.resetsAt, true)}</span>
                     <strong style="color:var(--cx-fg)">${q.secondary.remainingPercent}%</strong>
                   </div>
                   <div class="quota-track"><div class="quota-fill ${barCls(q.secondary.remainingPercent)}" style="width:${q.secondary.remainingPercent}%"></div></div>`
                : ""
            }
          </div>

          ${
            claude
              ? (() => {
                  const agy = claude.agy;
                  const cli = claude.cli;
                  const agyQ = agy?.quota;
                  const backendVal = settings.claudeBackend || "auto";
                  const headTitle =
                    claude.activeBackend === "agy"
                      ? "Claude (Antigravity)"
                      : claude.activeBackend === "claude-cli"
                        ? "Claude Code API"
                        : "Claude";
                  const headRight =
                    claude.activeBackend === "agy"
                      ? `<span style="color:var(--cx-muted)">${agy?.canAutoUse ? "订阅额度" : "受限"}</span>`
                      : `<span><strong>$${claude.dailyCostUsd.toFixed(2)}</strong>${claude.dailyBudgetUsd > 0 ? ` / $${claude.dailyBudgetUsd.toFixed(1)}` : " · 无上限"}</span>`;
                  return `<div class="quota-meter">
                   <div class="quota-meter-head">
                     <span style="display:inline-flex;align-items:center;gap:6px">
                       <span class="dot ${claude.canAutoUse ? "ok" : "warn"}"></span>
                       <strong>${headTitle}</strong>
                     </span>
                     ${headRight}
                   </div>
                   <div class="seg-group" style="margin-top:6px">
                     ${(
                       [
                         ["auto", "自动 (优先AGY)"],
                         ["agy", "Antigravity"],
                         ["claude-cli", "Claude API"],
                       ] as const
                     )
                       .map(
                         ([val, label]) =>
                           `<button class="seg-btn ${backendVal === val ? "active" : ""}" data-claude-backend-val="${val}">${label}</button>`,
                       )
                       .join("")}
                   </div>
                   ${
                     agy?.available && agyQ?.primary
                       ? `<div class="quota-meter-head" style="font-size:11px;color:var(--cx-muted);margin-top:6px">
                            <span>AGY 5 小时窗口 · ${agyQ.primary.resetsAt ? `重置 ${formatReset(agyQ.primary.resetsAt)}` : "满额"}</span>
                            <strong style="color:var(--cx-fg)">${agyQ.primary.remainingPercent}%</strong>
                          </div>
                          <div class="quota-track"><div class="quota-fill ${barCls(agyQ.primary.remainingPercent)}" style="width:${agyQ.primary.remainingPercent}%"></div></div>`
                       : ""
                   }
                   ${
                     agy?.available && agyQ?.secondary
                       ? `<div class="quota-meter-head" style="font-size:11px;color:var(--cx-muted);margin-top:4px">
                            <span>AGY 7 天窗口 · ${agyQ.secondary.resetsAt ? `重置 ${formatReset(agyQ.secondary.resetsAt, true)}` : "满额"}</span>
                            <strong style="color:var(--cx-fg)">${agyQ.secondary.remainingPercent}%</strong>
                          </div>
                          <div class="quota-track"><div class="quota-fill ${barCls(agyQ.secondary.remainingPercent)}" style="width:${agyQ.secondary.remainingPercent}%"></div></div>`
                       : ""
                   }
                   ${
                     !agy?.available && backendVal !== "claude-cli"
                       ? `<div style="font-size:11px;color:var(--cx-muted);margin-top:6px">${escapeHtml(agy?.summary || "未检测到 agy.exe")}</div>`
                       : ""
                   }
                   ${
                     cli?.configured || backendVal === "claude-cli"
                       ? `${
                            claude.activeBackend === "agy"
                              ? `<div class="quota-meter-head" style="font-size:11px;color:var(--cx-muted);margin-top:6px">
                                   <span>备用 Claude API 今日花费</span>
                                   <strong style="color:var(--cx-fg)">$${claude.dailyCostUsd.toFixed(2)}${claude.dailyBudgetUsd > 0 ? ` / $${claude.dailyBudgetUsd.toFixed(1)}` : ""}</strong>
                                 </div>`
                              : ""
                          }
                          ${
                            claude.dailyBudgetUsd > 0
                              ? `<div class="quota-track"><div class="quota-fill ${barCls(100 - claudePct)}" style="width:${claudePct}%"></div></div>`
                              : ""
                          }
                          <div class="setting-row" style="padding:4px 0 0">
                            <div class="setting-label">
                              <span>API 每日预算上限 ($5/天, $1.5/任务)</span>
                            </div>
                            <button id="toggleClaudeBudgetBtn" class="switch ${claude.dailyBudgetUsd > 0 ? "on" : ""}" role="switch" aria-checked="${claude.dailyBudgetUsd > 0}">
                              <span class="switch-thumb"></span>
                            </button>
                          </div>`
                       : ""
                   }
                 </div>`;
                })()
              : ""
          }
        </div>

        <div class="sheet-section">
          <div class="sheet-section-title">路由策略</div>
          <div class="seg-group">
            ${(
              [
                ["cost-smart", "省钱优先"],
                ["quality-first", "质量优先"],
                ["codex-only", "仅用 GPT"],
                ["claude-only", "仅用 Claude"],
              ] as const
            )
              .map(
                ([val, label]) =>
                  `<button class="seg-btn ${settings.routingStrategy === val ? "active" : ""}" data-strategy-val="${val}">${label}</button>`,
              )
              .join("")}
          </div>
        </div>

        <div class="sheet-section">
          <div class="sheet-section-title">编排控制</div>
          <div class="setting-row">
            <div class="setting-label">
              <strong>最大并发数</strong>
              <span>同时运行的子代理上限</span>
            </div>
            <select id="concurrencySelect" class="select-compact">
              ${[1, 2, 3, 4, 5, 6]
                .map(
                  (n) =>
                    `<option value="${n}" ${settings.maxConcurrency === n ? "selected" : ""}>${n} 并发</option>`,
                )
                .join("")}
            </select>
          </div>
          <div class="setting-row">
            <div class="setting-label">
              <strong>自动编排</strong>
              <span>允许指挥官自动派发双引擎子代理</span>
            </div>
            <button id="toggleAutoBtn" class="switch ${settings.autoOrchestrate ? "on" : ""}" role="switch" aria-checked="${settings.autoOrchestrate}">
              <span class="switch-thumb"></span>
            </button>
          </div>
          <div class="setting-row">
            <div class="setting-label">
              <strong>完成后自动通知</strong>
              <span>子代理结束时自动唤醒当前对话</span>
            </div>
            <button id="toggleNotifyBtn" class="switch ${settings.autoNotify !== false ? "on" : ""}" role="switch" aria-checked="${settings.autoNotify !== false}">
              <span class="switch-thumb"></span>
            </button>
          </div>
        </div>

        ${renderPushSettingsSection(snap)}

        <div class="sheet-actions">
          <button class="btn" data-refresh-all style="flex:1">${icons.refresh(13)} 刷新状态</button>
          ${
            doneCount > 0
              ? `<button id="clearBtn" class="btn danger" style="flex:1">${icons.trash(13)} 清理历史 (${doneCount})</button>`
              : ""
          }
        </div>
      `;

  return `
    <div class="sheet-backdrop" id="settingsBackdrop">
      <div class="sheet-panel" role="dialog" aria-modal="true">
        <div class="sheet-head">
          <div class="sheet-title">${icons.sliders(14)} ${viewMode === "remote" ? "远程终端策略" : "调度与配额设置"}</div>
          <button class="icon-btn" data-close-settings title="关闭">${icons.x(14)}</button>
        </div>
        <div class="sheet-body">${bodyHtml}</div>
      </div>
    </div>
  `;
}

function renderNewTaskStage(snap: DashboardSnapshot): string {
  const { environment, settings } = snap;
  const claude = environment.claude;
  const gptRem = environment.quota?.primary?.remainingPercent;
  const agyRem =
    claude?.agy?.quota?.primary?.remainingPercent ??
    claude?.agy?.quota?.effectiveRemainingPct;
  const claudeStatusText =
    claude?.activeBackend === "agy"
      ? `Claude (AGY${typeof agyRem === "number" ? ` ${agyRem}%` : ""}) ${claude.canAutoUse ? "就绪" : "受限"}`
      : `Claude (API) ${claude?.canAutoUse ? "就绪" : "受限"}`;
  const claudeEngineOptionLabel =
    claude?.activeBackend === "agy" ? "Claude (Antigravity)" : "Claude (API)";
  const allModels = [
    `<option value="" ${composeDraft.model === "" ? "selected" : ""}>模型: 自动</option>`,
    ...environment.models.map(
      (m) =>
        `<option value="${escapeHtml(m.slug)}" ${composeDraft.model === m.slug ? "selected" : ""}>[GPT] ${escapeHtml(m.displayName)}</option>`,
    ),
    ...(claude?.availableModels ?? []).map(
      (m) =>
        `<option value="${escapeHtml(m.slug)}" ${composeDraft.model === m.slug ? "selected" : ""}>[Claude] ${escapeHtml(m.displayName)}</option>`,
    ),
  ].join("");

  return `
    <main class="stage">
      <div class="welcome-stage">
        <div class="welcome-inner">
          <div class="welcome-hero">
            <h2>派发 GPT / Claude 子代理任务</h2>
            <div class="welcome-status-line">
              <span class="welcome-status-item">
                <span class="dot ${environment.loggedIn ? "ok" : "warn"}"></span>
                <span>GPT Plus ${environment.loggedIn ? (typeof gptRem === "number" ? `就绪 (${gptRem}%)` : "就绪") : "未登录"}</span>
              </span>
              <span class="welcome-status-item">
                <span class="dot ${claude?.canAutoUse ? "ok" : "warn"}"></span>
                <span>${claudeStatusText}</span>
              </span>
              <span class="welcome-status-item">· 策略：${strategyLabel(settings.routingStrategy)}</span>
              <button class="icon-btn" data-refresh-all title="刷新状态" style="width:22px;height:22px">${icons.refresh(12)}</button>
            </div>
          </div>

          <div class="composer-box">
            <textarea id="qPrompt" rows="4" placeholder="描述你想让 GPT 或 Claude 执行的任务...（Ctrl+Enter 发送）">${escapeHtml(composeDraft.prompt)}</textarea>
            ${
              advancedComposeOpen
                ? `<div class="advanced-grid">
                     <div class="advanced-field">
                       <span class="advanced-label">任务名称</span>
                       <input id="qName" class="input-compact" type="text" placeholder="留空自动生成" value="${escapeHtml(composeDraft.name)}" />
                     </div>
                     <div class="advanced-field">
                       <span class="advanced-label">工作目录 (cwd)</span>
                       <input id="qCwd" class="input-compact" type="text" placeholder="留空使用默认工作区" value="${escapeHtml(composeDraft.cwd)}" />
                     </div>
                     <div class="advanced-field advanced-span">
                       <span class="advanced-label">可选里程碑（逗号分隔）</span>
                       <input id="qSteps" class="input-compact" type="text" placeholder="例如：阅读源码, 定位问题, 给出方案" value="${escapeHtml(composeDraft.steps)}" />
                     </div>
                     <label class="advanced-span" style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--cx-muted);cursor:pointer">
                       <input id="qWorktree" type="checkbox" ${composeDraft.worktree ? "checked" : ""} /> 在独立 Git Worktree 中运行
                     </label>
                   </div>`
                : ""
            }
            <div class="composer-toolbar">
              <div class="composer-pills">
                <select id="qEngine" class="select-compact">
                  <option value="auto" ${composeDraft.engine === "auto" ? "selected" : ""}>引擎: 自动</option>
                  <option value="codex" ${composeDraft.engine === "codex" ? "selected" : ""}>GPT (Plus)</option>
                  <option value="claude" ${composeDraft.engine === "claude" ? "selected" : ""}>${claudeEngineOptionLabel}</option>
                </select>
                <select id="qModel" class="select-compact">${allModels}</select>
                <select id="qEffort" class="select-compact">
                  <option value="auto" ${composeDraft.effort === "auto" ? "selected" : ""}>档位: 自动</option>
                  <option value="low" ${composeDraft.effort === "low" ? "selected" : ""}>low</option>
                  <option value="medium" ${composeDraft.effort === "medium" ? "selected" : ""}>medium</option>
                  <option value="high" ${composeDraft.effort === "high" ? "selected" : ""}>high</option>
                  <option value="xhigh" ${composeDraft.effort === "xhigh" ? "selected" : ""}>xhigh</option>
                </select>
                <select id="qMode" class="select-compact">
                  <option value="read-only" ${composeDraft.mode === "read-only" ? "selected" : ""}>只读</option>
                  <option value="review" ${composeDraft.mode === "review" ? "selected" : ""}>Review</option>
                  <option value="workspace-write" ${composeDraft.mode === "workspace-write" ? "selected" : ""}>可改文件</option>
                </select>
                <button id="advancedComposeToggle" class="btn subtle ${advancedComposeOpen ? "active-ghost" : ""}" style="padding:3px 7px">${icons.sliders(12)} 高级选项</button>
              </div>
              <button id="submitQuickBtn" class="btn primary">${icons.send(12)} 派发任务</button>
            </div>
          </div>

          <div class="preset-grid">
            <button class="preset-card" data-preset="梳理当前项目目录结构、核心入口和主要模块职责，给出简明概览" data-mode="read-only" data-name="项目结构调研">
              <div class="preset-card-head">${icons.search(14)} <span>项目结构调研</span></div>
              <div class="preset-card-desc">快速理清目录结构、核心入口与模块边界</div>
            </button>
            <button class="preset-card" data-preset="审查当前仓库近期改动，重点检查边界条件、错误处理和并发隐患" data-mode="review" data-name="代码 Review">
              <div class="preset-card-head">${icons.shield(14)} <span>代码 Review</span></div>
              <div class="preset-card-desc">排查边界条件、错误处理与潜在并发风险</div>
            </button>
            <button class="preset-card" data-preset="检查工程依赖、配置脚本与潜在构建风险，给出改进建议" data-mode="read-only" data-name="配置健康巡检">
              <div class="preset-card-head">${icons.wrench(14)} <span>配置健康巡检</span></div>
              <div class="preset-card-desc">诊断依赖版本、构建脚本与环境配置隐患</div>
            </button>
          </div>
        </div>
      </div>
    </main>
  `;
}

function renderThreadStage(t: CodexTask): string {
  const elapsed = formatDuration(t.startedAt, t.finishedAt);
  const cachePct =
    t.usage.inputTokens > 0
      ? Math.round((t.usage.cachedInputTokens / t.usage.inputTokens) * 100)
      : 0;
  const isActive = t.status === "running" || t.status === "queued";
  const stepsOpen = isStepsExpanded(t);
  const promptOpen = expandedPrompts.has(t.id);
  const promptFirstLine = t.prompt.replace(/\s+/g, " ").trim();
  const canResume = Boolean(t.threadId) && !isActive;

  const heroHtml = isActive
    ? `<div class="status-hero is-active">
         <div class="hero-top">
           <span class="hero-phase">${escapeHtml(t.phase || statusLabel(t.status))}</span>
           <span class="hero-pct">${t.progress}%</span>
         </div>
         <div class="progress-track">
           <div class="progress-fill ${t.status}" style="width:${t.progress}%"></div>
         </div>
         <div class="hero-meta">
           <span>${statusLabel(t.status)} · 用时 <span data-timer-id="${escapeHtml(t.id)}">${elapsed}</span></span>
           <span>in ${formatTokens(t.usage.inputTokens)} (${cachePct}% cache) / out ${formatTokens(t.usage.outputTokens)}${typeof t.costUsd === "number" && t.costUsd > 0 ? ` · $${t.costUsd.toFixed(4)}` : ""}</span>
         </div>
         ${
           t.steps.length > 0
             ? `<div class="stepper">
                 ${t.steps
                   .map((s) => {
                     const ind =
                       s.status === "done"
                         ? icons.check(11)
                         : s.status === "active"
                           ? `<span class="dot running" style="width:6px;height:6px"></span>`
                           : `<span class="dot" style="width:5px;height:5px"></span>`;
                     return `<span class="step-chip ${s.status}">${ind} <span>${escapeHtml(s.label)}</span></span>`;
                   })
                   .join("")}
               </div>`
             : ""
         }
       </div>`
    : `<div class="status-hero is-compact ${t.status}">
         <div class="compact-status-left ${t.status}">
           ${t.status === "completed" ? icons.checkCircle(14) : t.status === "failed" ? icons.xCircle(14) : icons.stop(13)}
           <span>${statusLabel(t.status)}</span>
           ${t.phase ? `<span style="font-weight:400;color:var(--cx-muted)">· ${escapeHtml(t.phase)}</span>` : ""}
         </div>
         <div class="compact-status-meta">
           <span data-timer-id="${escapeHtml(t.id)}">${elapsed}</span>
           <span>·</span>
           <span>in ${formatTokens(t.usage.inputTokens)} (${cachePct}% cache) / out ${formatTokens(t.usage.outputTokens)}</span>
           ${typeof t.costUsd === "number" && t.costUsd > 0 ? `<span>· $${t.costUsd.toFixed(4)}</span>` : ""}
         </div>
       </div>`;

  return `
    <main class="stage">
      <div class="stage-header">
        <div class="stage-header-left">
          <div class="stage-title-row">
            <span class="dot ${t.status}"></span>
            <h1 class="stage-title">${escapeHtml(t.name)}</h1>
            <span class="engine-badge ${t.engine}">${t.engine === "claude" ? "Claude" : "GPT"}</span>
          </div>
          <div class="stage-subtitle">
            <span>${escapeHtml(t.model)}</span>
            <span>·</span>
            <span>${escapeHtml(t.effort)}</span>
            ${t.engine === "claude" && t.claudeBackend ? `<span>·</span><span>${t.claudeBackend === "agy" ? "AGY" : "API"}</span>` : ""}
            <span>·</span>
            <span>${escapeHtml(t.mode)}${t.worktree ? " + worktree" : ""}</span>
            ${t.autoRouted ? `<span>·</span><span title="${escapeHtml(t.routeReason || "")}">自动路由</span>` : ""}
          </div>
        </div>
        <div class="stage-actions">
          ${
            isActive
              ? `<button class="btn danger" data-action="cancel" data-id="${escapeHtml(t.id)}">${icons.stop(12)} 停止</button>`
              : t.status === "failed" || t.status === "cancelled"
                ? `<button class="btn primary" data-action="retry" data-id="${escapeHtml(t.id)}">${icons.rotateCcw(12)} 重试</button>`
                : t.status === "completed" && canSendMessage
                  ? `<button class="btn primary" data-action="send" data-id="${escapeHtml(t.id)}">${icons.send(12)} 发给指挥官</button>`
                  : ""
          }
          <button class="icon-btn" data-refresh-all title="刷新任务状态">${icons.refresh(14)}</button>
        </div>
      </div>

      ${heroHtml}

      <div class="timeline" id="timelineScroll">
        <div class="stage-content">
          <div class="prompt-disclosure">
            <button class="prompt-disclosure-head" data-action="toggle-prompt" data-id="${escapeHtml(t.id)}">
              <span class="prompt-tag">指令</span>
              <span class="prompt-preview-line">${escapeHtml(promptFirstLine)}</span>
              ${promptOpen ? icons.chevronDown(13) : icons.chevronRight(13)}
            </button>
            ${
              promptOpen
                ? `<div class="prompt-disclosure-body">${escapeHtml(t.prompt)}</div>`
                : ""
            }
          </div>

          ${
            t.error
              ? `<div class="error-banner"><strong>执行异常：</strong>${escapeHtml(t.error)}</div>`
              : ""
          }

          ${
            t.finalMessage || t.changedFiles.length > 0
              ? `<section class="assistant-card">
                  <div class="assistant-card-head">
                    <span style="display:inline-flex;align-items:center;gap:5px">${icons.sparkles(13)} 执行结果</span>
                    ${t.changedFiles.length > 0 ? `<span>${t.changedFiles.length} 个变更文件</span>` : ""}
                  </div>
                  <div class="assistant-card-body">
                    ${
                      t.finalMessage
                        ? `<div class="md-body">${renderMarkdown(t.finalMessage)}</div>`
                        : `<div style="color:var(--cx-muted);font-size:12px">已产生文件变更，等待最终总结...</div>`
                    }
                    ${
                      t.changedFiles.length > 0
                        ? `<div class="file-chips">
                            ${t.changedFiles
                              .map(
                                (f) =>
                                  `<button class="file-chip" data-action="open-file" data-cwd="${escapeHtml(t.worktreePath || t.cwd)}" data-file="${escapeHtml(f)}" title="${escapeHtml(f)}">${icons.file(12)} <span>${escapeHtml(f.split(/[\\/]/).pop() || f)}</span></button>`,
                              )
                              .join("")}
                          </div>`
                        : ""
                    }
                  </div>
                </section>`
              : isActive
                ? `<div class="working-placeholder">${icons.clock(14)} <span>子代理正在执行中，结果与文件变更将实时显示在此处...</span></div>`
                : ""
          }

          <section class="steps-panel">
            <button class="steps-panel-head" data-action="toggle-steps" data-id="${escapeHtml(t.id)}">
              <span class="steps-panel-head-left">${icons.terminal(13)} 执行轨迹 · ${t.logs.length} 条日志</span>
              <span>${stepsOpen ? icons.chevronDown(13) : icons.chevronRight(13)}</span>
            </button>
            ${
              stepsOpen
                ? `<div class="steps-panel-body">
                    ${
                      t.routeReason
                        ? `<div class="step-row route"><span class="ts">--:--</span><span class="kind-tag">ROUTE</span><span class="txt">${escapeHtml(t.routeReason)}</span></div>`
                        : ""
                    }
                    ${
                      t.logs.length === 0
                        ? `<div class="step-row"><span class="txt" style="color:var(--cx-muted)">等待事件输出...</span></div>`
                        : t.logs
                            .map(
                              (l) =>
                                `<div class="step-row ${l.kind}"><span class="ts">${new Date(l.ts).toLocaleTimeString()}</span><span class="kind-tag">${stepKindTag(l.kind)}</span><span class="txt">${escapeHtml(l.text)}</span></div>`,
                            )
                            .join("")
                    }
                  </div>`
                : ""
            }
          </section>
        </div>
      </div>

      ${
        canResume
          ? `<div class="composer-dock">
              <div class="composer-dock-inner">
                <div class="composer-box">
                  <textarea id="followupInput" rows="2" placeholder="向这个 ${t.engine === "claude" ? "Claude" : "GPT"} 会话继续追问或要求修改...（Enter 发送，Shift+Enter 换行）"></textarea>
                  <div class="composer-toolbar">
                    <span style="font-size:11px;color:var(--cx-muted)">复用会话 <code>${escapeHtml(t.threadId!.slice(0, 12))}…</code></span>
                    <button id="sendFollowupBtn" class="btn primary" data-id="${escapeHtml(t.id)}">${icons.send(12)} 续接发送</button>
                  </div>
                </div>
              </div>
            </div>`
          : ""
      }
    </main>
  `;
}

function render(): void {
  const root = document.getElementById("root");
  if (!root) return;

  if (!snapshot) {
    root.innerHTML = `<div class="welcome-stage"><div class="welcome-inner"><div class="welcome-hero"><h2>正在连接 AI Orchestrator...</h2></div></div></div>`;
    return;
  }

  // Capture scroll positions before replacing DOM
  const prevTimeline = document.getElementById("timelineScroll")?.scrollTop ?? 0;
  const prevUuTimeline = document.getElementById("uuTimelineScroll")?.scrollTop ?? 0;
  const threadListEl = document.querySelector(".thread-list") as HTMLElement | null;
  const prevThreadTop = threadListEl?.scrollTop ?? 0;
  const prevThreadLeft = threadListEl?.scrollLeft ?? 0;
  const stepsBodyEl = document.querySelector(".steps-panel-body") as HTMLElement | null;
  const prevStepsTop = stepsBodyEl?.scrollTop ?? 0;

  if (snapshot.tasks.length === 0) {
    composeNewMode = true;
    selectedTaskId = null;
  } else if (
    !composeNewMode &&
    (!selectedTaskId || !snapshot.tasks.some((t) => t.id === selectedTaskId))
  ) {
    selectedTaskId = snapshot.tasks[0].id;
  }

  if (snapshot.uu && snapshot.uu.devices.length > 0) {
    if (
      !selectedUuDeviceId ||
      !snapshot.uu.devices.some((d) => d.deviceId === selectedUuDeviceId)
    ) {
      const online = snapshot.uu.devices.find((d) => d.isOnline);
      selectedUuDeviceId = (online || snapshot.uu.devices[0]).deviceId;
    }
  }

  const activeTask =
    !composeNewMode && selectedTaskId
      ? snapshot.tasks.find((t) => t.id === selectedTaskId) ?? null
      : null;

  const sidebarHtml = renderSidebar(snapshot);
  const stageHtml =
    viewMode === "remote"
      ? renderRemoteStage(
          snapshot.uu,
          selectedUuDeviceId,
          selectedUuSession,
          uuBusy,
          {
            aliasEditing: uuAliasEditing,
            expandedJobId: uuExpandedJobId,
            expandedJobOutput: uuExpandedJobOutput,
            auditExpanded: uuAuditExpanded,
          },
        )
      : activeTask
        ? renderThreadStage(activeTask)
        : renderNewTaskStage(snapshot);
  const sheetHtml = settingsOpen ? renderSettingsSheet(snapshot) : "";

  root.innerHTML = `<div class="workspace">${sidebarHtml}${stageHtml}</div>${sheetHtml}`;

  // Restore scroll positions
  const nextTimeline = document.getElementById("timelineScroll");
  if (nextTimeline) nextTimeline.scrollTop = prevTimeline;
  const nextUuTimeline = document.getElementById("uuTimelineScroll");
  if (nextUuTimeline) nextUuTimeline.scrollTop = prevUuTimeline;
  const nextThreadList = document.querySelector(".thread-list") as HTMLElement | null;
  if (nextThreadList) {
    nextThreadList.scrollTop = prevThreadTop;
    nextThreadList.scrollLeft = prevThreadLeft;
  }
  const nextStepsBody = document.querySelector(".steps-panel-body") as HTMLElement | null;
  if (nextStepsBody) nextStepsBody.scrollTop = prevStepsTop;

  bindEvents();
}

function bindEvents(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-new-thread]").forEach((btn) => {
    btn.addEventListener("click", () => {
      viewMode = "tasks";
      composeNewMode = true;
      closeSettingsSheet();
      render();
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-open-settings]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncComposeDraftFromDom();
      if (settingsOpen) {
        closeSettingsSheet();
      } else {
        settingsOpen = true;
        if (!pushDraftDirty && snapshot?.push?.config) {
          pushDraft = { ...snapshot.push.config };
        }
        if (!snapshot?.push) {
          void callAppTool("app_push", { op: "get" });
        }
      }
      render();
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-close-settings]").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeSettingsSheet();
      render();
    });
  });

  document.getElementById("settingsBackdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) {
      closeSettingsSheet();
      render();
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-refresh-all]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void pollOnce();
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-strategy-val]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const val = btn.dataset.strategyVal as RoutingStrategy | undefined;
      if (val) {
        await callAppTool("app_settings", { routingStrategy: val });
      }
    });
  });

  document
    .querySelectorAll<HTMLButtonElement>("[data-claude-backend-val]")
    .forEach((btn) => {
      btn.addEventListener("click", async () => {
        const val = btn.dataset.claudeBackendVal as ClaudeBackend | undefined;
        if (val) {
          await callAppTool("app_settings", { claudeBackend: val });
        }
      });
    });

  document
    .getElementById("toggleClaudeBudgetBtn")
    ?.addEventListener("click", async () => {
      const curDaily = snapshot?.settings.claudeDailyBudgetUsd ?? 0;
      if (curDaily > 0) {
        await callAppTool("app_settings", {
          claudeDailyBudgetUsd: 0,
          claudeMaxTaskBudgetUsd: 0,
        });
      } else {
        await callAppTool("app_settings", {
          claudeDailyBudgetUsd: 5,
          claudeMaxTaskBudgetUsd: 1.5,
        });
      }
    });

  document.querySelectorAll<HTMLButtonElement>("[data-view-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncComposeDraftFromDom();
      const next = (btn.dataset.viewMode as "tasks" | "remote") || "tasks";
      viewMode = next;
      closeSettingsSheet();
      render();
      if (next === "remote") {
        void callAppTool("app_uu_state", { refresh: true });
      }
    });
  });

  // Remote view event bindings
  document.getElementById("uuRefreshBtn")?.addEventListener("click", () => {
    void callAppTool("app_uu_act", {
      op: "refresh",
      deviceId: selectedUuDeviceId || undefined,
    });
  });
  document.getElementById("uuStageRefreshBtn")?.addEventListener("click", () => {
    void callAppTool("app_uu_act", {
      op: "refresh",
      deviceId: selectedUuDeviceId || undefined,
    });
  });
  document.getElementById("uuSheetRefreshBtn")?.addEventListener("click", () => {
    void callAppTool("app_uu_act", {
      op: "refresh",
      deviceId: selectedUuDeviceId || undefined,
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-uu-device]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextId = btn.dataset.uuDevice || null;
      if (nextId !== selectedUuDeviceId) {
        selectedUuDeviceId = nextId;
        uuAliasEditing = false;
        uuExpandedJobId = null;
        uuExpandedJobOutput = "";
        const dev = snapshot?.uu?.devices.find((d) => d.deviceId === nextId);
        const sessions = nextId ? snapshot?.uu?.sessionsByDevice[nextId] || [] : [];
        selectedUuSession =
          sessions[0]?.name || defaultSessionForPlatform(dev?.platform);
      }
      render();
      if (selectedUuDeviceId) {
        void callAppTool("app_uu_act", {
          op: "refresh",
          deviceId: selectedUuDeviceId,
        });
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-uu-session]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedUuSession = btn.dataset.uuSession || "orch-default";
      render();
    });
  });

  document.getElementById("uuNewSessionBtn")?.addEventListener("click", async () => {
    if (!selectedUuDeviceId) return;
    const name = `orch-${Date.now().toString(36).slice(-4)}`;
    selectedUuSession = name;
    await callAppTool("app_uu_act", {
      op: "new",
      deviceId: selectedUuDeviceId,
      session: name,
    });
  });

  document.getElementById("uuToggleEnabledBtn")?.addEventListener("click", async () => {
    const cur = Boolean(snapshot?.uu?.settings.enabled);
    await callAppTool("app_uu_settings", { enabled: !cur });
  });

  document.getElementById("uuToggleReadOnlyBtn")?.addEventListener("click", async () => {
    const cur = Boolean(snapshot?.uu?.settings.readOnly);
    await callAppTool("app_uu_settings", { readOnly: !cur });
  });

  document.getElementById("uuToggleSkipConfirmBtn")?.addEventListener("click", async () => {
    const cur = Boolean(snapshot?.uu?.settings.skipConfirmForAllowlist);
    await callAppTool("app_uu_settings", { skipConfirmForAllowlist: !cur });
  });

  document
    .getElementById("uuConfirmModeSelect")
    ?.addEventListener("change", async (e) => {
      const val = (e.target as HTMLSelectElement).value as
        | "allowlist"
        | "always"
        | "off";
      await callAppTool("app_uu_settings", { confirmMode: val });
    });

  document.getElementById("uuEditAliasBtn")?.addEventListener("click", () => {
    uuAliasEditing = !uuAliasEditing;
    render();
    if (uuAliasEditing) {
      const inp = document.getElementById("uuAliasInput") as HTMLInputElement | null;
      inp?.focus();
    }
  });

  document.getElementById("uuAliasCancelBtn")?.addEventListener("click", () => {
    uuAliasEditing = false;
    render();
  });

  document.getElementById("uuAliasSaveBtn")?.addEventListener("click", async (e) => {
    const id = (e.currentTarget as HTMLButtonElement).dataset.deviceId;
    const inp = document.getElementById("uuAliasInput") as HTMLInputElement | null;
    if (id) {
      uuAliasEditing = false;
      await callAppTool("app_uu_act", {
        op: "set_alias",
        deviceId: id,
        alias: inp?.value.trim() || "",
      });
    }
  });

  document.getElementById("uuRevokeTrustBtn")?.addEventListener("click", async (e) => {
    const id = (e.currentTarget as HTMLButtonElement).dataset.deviceId;
    if (id) await callAppTool("app_uu_act", { op: "revoke_trust", deviceId: id });
  });

  document.getElementById("uuAuditToggleHead")?.addEventListener("click", () => {
    const curJobs = snapshot?.uu?.jobs?.filter(
      (j) => !selectedUuDeviceId || j.deviceId === selectedUuDeviceId,
    );
    const curOpen = uuAuditExpanded ?? (curJobs?.length ?? 0) === 0;
    uuAuditExpanded = !curOpen;
    render();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-uu-read-job]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const jobId = btn.dataset.uuReadJob;
      if (!jobId) return;
      if (uuExpandedJobId === jobId) {
        uuExpandedJobId = null;
        uuExpandedJobOutput = "";
        render();
        return;
      }
      const res = await app.callServerTool({
        name: "app_uu_act",
        arguments: { op: "read_job", jobId, offset: 0 },
      });
      const sc = res?.structuredContent as { output?: string } | undefined;
      uuExpandedJobId = jobId;
      uuExpandedJobOutput = sc?.output || "(无输出)";
      render();
    });
  });

  document.getElementById("uuSetDefaultBtn")?.addEventListener("click", async (e) => {
    const id = (e.currentTarget as HTMLButtonElement).dataset.deviceId;
    if (id) await callAppTool("app_uu_act", { op: "set_default", deviceId: id });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-uu-cancel-job]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const jobId = btn.dataset.uuCancelJob;
      if (jobId) {
        await callAppTool("app_uu_act", { op: "cancel_job", jobId });
      }
    });
  });

  document.getElementById("uuToggleAllowBtn")?.addEventListener("click", async (e) => {
    const id = (e.currentTarget as HTMLButtonElement).dataset.deviceId;
    if (id) await callAppTool("app_uu_act", { op: "toggle_allow", deviceId: id });
  });

  document.getElementById("uuKillSessionBtn")?.addEventListener("click", async (e) => {
    const id = (e.currentTarget as HTMLButtonElement).dataset.deviceId;
    if (id) {
      await callAppTool("app_uu_act", {
        op: "kill",
        deviceId: id,
        session: selectedUuSession,
      });
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-uu-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const act = btn.dataset.uuAct;
      const pendingId = btn.dataset.pendingId;
      if (!pendingId) return;
      if (act === "approve") {
        await callAppTool("app_uu_act", { op: "approve", pendingId });
      } else if (act === "approve-trust") {
        await callAppTool("app_uu_act", {
          op: "approve",
          pendingId,
          trustMinutes: 30,
        });
      } else if (act === "approve-allow") {
        await callAppTool("app_uu_act", {
          op: "approve",
          pendingId,
          alsoAllowDevice: true,
        });
      } else if (act === "reject") {
        await callAppTool("app_uu_act", { op: "reject", pendingId });
      }
    });
  });

  const runUuCommand = async () => {
    if (!selectedUuDeviceId || uuBusy) return;
    const input = document.getElementById("uuCmdInput") as HTMLTextAreaElement | null;
    const cmd = input?.value.trim() || "";
    if (!cmd) return;
    const shell =
      ((document.getElementById("uuShellSelect") as HTMLSelectElement | null)
        ?.value as UuShell) || "powershell";
    const sess =
      (document.getElementById("uuSessionInput") as HTMLInputElement | null)?.value.trim() ||
      selectedUuSession;
    selectedUuSession = sess;
    if (input) input.value = "";
    uuBusy = true;
    render();
    try {
      await callAppTool("app_uu_act", {
        op: "exec",
        deviceId: selectedUuDeviceId,
        session: sess,
        shell,
        command: cmd,
      });
    } finally {
      uuBusy = false;
      render();
    }
  };

  document.getElementById("uuRunCmdBtn")?.addEventListener("click", () => {
    void runUuCommand();
  });
  document.getElementById("uuCmdInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void runUuCommand();
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      filterTab = (btn.dataset.filter as "all" | "active" | "done") || "all";
      render();
    });
  });

  document
    .querySelectorAll<HTMLButtonElement>("[data-select-id]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        syncComposeDraftFromDom();
        selectedTaskId = btn.dataset.selectId || null;
        composeNewMode = false;
        render();
      });
    });

  document
    .getElementById("concurrencySelect")
    ?.addEventListener("change", async (e) => {
      const val = Number((e.target as HTMLSelectElement).value);
      await callAppTool("app_settings", { maxConcurrency: val });
    });

  document
    .getElementById("toggleAutoBtn")
    ?.addEventListener("click", async () => {
      const current = Boolean(snapshot?.settings.autoOrchestrate);
      await callAppTool("app_settings", { autoOrchestrate: !current });
    });

  document
    .getElementById("toggleNotifyBtn")
    ?.addEventListener("click", async () => {
      const current = snapshot?.settings.autoNotify !== false;
      await callAppTool("app_settings", { autoNotify: !current });
    });

  document
    .getElementById("pushEnabledBtn")
    ?.addEventListener("click", async () => {
      syncPushDraftFromDom();
      const draft = getActivePushDraft();
      const nextEnabled = !draft.enabled;
      draft.enabled = nextEnabled;
      pushTestFeedback = null;
      if (nextEnabled) {
        pushExpanded = true;
        if (isDraftPushConfigured(draft)) {
          pushDraftDirty = false;
          await callPushTool({ op: "save", ...draft });
          return;
        }
        pushDraftDirty = true;
        render();
        return;
      }
      pushExpanded = false;
      pushDraftDirty = false;
      await callPushTool({ op: "save", ...draft });
    });

  document.querySelectorAll<HTMLButtonElement>("[data-push-channel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncPushDraftFromDom();
      const ch = btn.dataset.pushChannel as PushChannel | undefined;
      if (!ch) return;
      const draft = getActivePushDraft();
      draft.channel = ch;
      pushDraftDirty = true;
      pushTestFeedback = null;
      render();
    });
  });

  for (const id of [
    "pushBarkTarget",
    "pushBarkLevel",
    "pushBarkSound",
    "pushBarkGroup",
    "pushWebhookUrl",
    "pushWebhookAuth",
    "pushMinDuration",
  ]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener("input", () => {
      syncPushDraftFromDom();
      pushDraftDirty = true;
    });
    el.addEventListener("change", () => {
      syncPushDraftFromDom();
      pushDraftDirty = true;
    });
  }

  document
    .getElementById("pushNotifyErrorBtn")
    ?.addEventListener("click", () => {
      syncPushDraftFromDom();
      const draft = getActivePushDraft();
      draft.notifyOnError = !draft.notifyOnError;
      pushDraftDirty = true;
      render();
    });

  document
    .getElementById("pushNotifyAskBtn")
    ?.addEventListener("click", () => {
      syncPushDraftFromDom();
      const draft = getActivePushDraft();
      draft.notifyOnAskQuestion = !draft.notifyOnAskQuestion;
      pushDraftDirty = true;
      render();
    });

  document
    .getElementById("pushSaveBtn")
    ?.addEventListener("click", async () => {
      syncPushDraftFromDom();
      const draft = getActivePushDraft();
      pushBusy = true;
      pushTestFeedback = null;
      render();
      try {
        const sc = await callPushTool({ op: "save", ...draft });
        if (sc?.push) {
          pushDraftDirty = false;
          pushTestFeedback = { ok: true, text: "推送配置已保存" };
        } else {
          pushTestFeedback = { ok: false, text: "保存失败，请重试" };
        }
      } finally {
        pushBusy = false;
        render();
      }
    });

  document
    .getElementById("pushTestBtn")
    ?.addEventListener("click", async () => {
      syncPushDraftFromDom();
      const draft = getActivePushDraft();
      pushBusy = true;
      pushTestFeedback = null;
      render();
      try {
        const sc = await callPushTool({ op: "test", ...draft });
        const testRes = sc?.testResult as PushSendResult | undefined;
        if (sc?.push) {
          pushDraftDirty = false;
        }
        if (testRes?.ok) {
          pushTestFeedback = {
            ok: true,
            text: `测试通知已发送 (${testRes.elapsedMs}ms)${testRes.message ? ` · ${testRes.message}` : ""}`,
          };
        } else {
          pushTestFeedback = {
            ok: false,
            text: `发送失败：${testRes?.message || "请检查配置与网络连接"}`,
          };
        }
      } finally {
        pushBusy = false;
        render();
      }
    });

  document.getElementById("clearBtn")?.addEventListener("click", () => {
    void callAppTool("app_clear", {});
  });

  document
    .getElementById("advancedComposeToggle")
    ?.addEventListener("click", () => {
      syncComposeDraftFromDom();
      advancedComposeOpen = !advancedComposeOpen;
      render();
    });

  for (const id of [
    "qPrompt",
    "qName",
    "qCwd",
    "qSteps",
    "qEngine",
    "qModel",
    "qEffort",
    "qMode",
    "qWorktree",
  ]) {
    document.getElementById(id)?.addEventListener("input", syncComposeDraftFromDom);
    document.getElementById(id)?.addEventListener("change", syncComposeDraftFromDom);
  }

  document.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncComposeDraftFromDom();
      composeDraft.prompt = btn.dataset.preset || "";
      if (btn.dataset.name) composeDraft.name = btn.dataset.name;
      if (btn.dataset.mode) {
        composeDraft.mode = btn.dataset.mode as ComposeDraft["mode"];
      }
      const promptEl = document.getElementById("qPrompt") as HTMLTextAreaElement | null;
      const nameEl = document.getElementById("qName") as HTMLInputElement | null;
      const modeEl = document.getElementById("qMode") as HTMLSelectElement | null;
      if (promptEl) promptEl.value = composeDraft.prompt;
      if (nameEl) nameEl.value = composeDraft.name;
      if (modeEl) modeEl.value = composeDraft.mode;
      promptEl?.focus();
    });
  });

  const submitNewTask = async () => {
    syncComposeDraftFromDom();
    const prompt = composeDraft.prompt.trim();
    if (!prompt) return;

    const rawName = composeDraft.name.trim();
    const derivedName = prompt.replace(/\s+/g, " ").slice(0, 18);
    const name = rawName || derivedName || "AI Worker";
    const cwd = composeDraft.cwd.trim() || undefined;
    const model = composeDraft.model || undefined;
    const engine = composeDraft.engine || "auto";
    const effort = composeDraft.effort || "auto";
    const mode = composeDraft.mode || "read-only";
    const worktree = Boolean(composeDraft.worktree);
    const steps = composeDraft.steps
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

    composeDraft.prompt = "";
    composeDraft.steps = "";
    composeDraft.name = "";
    composeNewMode = false;
    selectedTaskId = null;
    await callAppTool("app_dispatch", {
      name,
      prompt,
      engine,
      cwd,
      mode,
      worktree,
      model,
      effort,
      steps: steps.length > 0 ? steps : undefined,
    });
  };

  document
    .getElementById("submitQuickBtn")
    ?.addEventListener("click", () => void submitNewTask());

  document
    .getElementById("qPrompt")
    ?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void submitNewTask();
      }
    });

  const submitFollowup = async (taskId: string) => {
    const input = document.getElementById("followupInput") as HTMLTextAreaElement | null;
    const text = input?.value.trim() || "";
    if (!text) return;
    if (input) input.value = "";
    await callAppTool("resume_worker", { taskId, prompt: text, notify: false });
  };

  document
    .getElementById("sendFollowupBtn")
    ?.addEventListener("click", (e) => {
      const id = (e.currentTarget as HTMLButtonElement).dataset.id || "";
      if (id) void submitFollowup(id);
    });

  document
    .getElementById("followupInput")
    ?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const id = selectedTaskId || "";
        if (id) void submitFollowup(id);
      }
    });

  document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const action = btn.dataset.action;
      const id = btn.dataset.id || "";
      if (action === "toggle-steps") {
        const task = snapshot?.tasks.find((x) => x.id === id);
        if (!task) return;
        if (isStepsExpanded(task)) {
          expandedSteps.delete(id);
          collapsedSteps.add(id);
        } else {
          collapsedSteps.delete(id);
          expandedSteps.add(id);
        }
        render();
      } else if (action === "toggle-prompt") {
        if (expandedPrompts.has(id)) expandedPrompts.delete(id);
        else expandedPrompts.add(id);
        render();
      } else if (action === "cancel") {
        await callAppTool("app_cancel", { taskId: id });
      } else if (action === "retry") {
        await callAppTool("app_retry", { taskId: id });
      } else if (action === "send") {
        const task = snapshot?.tasks.find((t) => t.id === id);
        if (task && canSendMessage) {
          const eng = task.engine === "claude" ? "Claude" : "GPT";
          const res = await app.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: `[AI Orchestrator] 子代理「${task.name}」(${eng}) 已完成。\n请调用 \`workers_status\`（taskIds: ["${task.id}"]）获取完整结果并向用户简洁汇报。`,
              },
            ],
          });
          if (!res?.isError) {
            await callAppTool("app_notify", { op: "ack_task", id: task.id });
          }
        }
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
          // Ignore -32601 on unsupported surfaces
        }
      }
    });
  });
}

async function callPushTool(
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await app.callServerTool({ name: "app_push", arguments: args });
    const sc = res.structuredContent as Record<string, unknown> | undefined;
    if (sc) {
      applySnapshot(sc);
      return sc;
    }
    return null;
  } catch {
    return null;
  }
}

async function callAppTool(
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  if (pollInFlight && name === "app_state") return;
  if (name === "app_state") pollInFlight = true;
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as Record<string, unknown>);
    }
  } catch {
    // Back off silently
  } finally {
    if (name === "app_state") pollInFlight = false;
  }
}

async function drainPendingNotifications(
  snap: DashboardSnapshotWithUu,
): Promise<void> {
  if (!canSendMessage || snap.settings.autoNotify === false) return;
  const pending = snap.pendingNotifications ?? [];
  for (const n of pending) {
    if (n.ageMs < 4500) continue;
    if (notifyingIds.has(n.id)) continue;
    notifyingIds.add(n.id);
    try {
      const claimRes = await app.callServerTool({
        name: "app_notify",
        arguments: { op: "claim", id: n.id },
      });
      const sc = claimRes?.structuredContent as
        | { claimed?: boolean; text?: string }
        | undefined;
      if (!sc?.claimed || !sc.text) continue;

      let sentOk = false;
      try {
        const msgRes = await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: sc.text }],
        });
        sentOk = !msgRes?.isError;
      } catch {
        sentOk = false;
      }

      await app.callServerTool({
        name: "app_notify",
        arguments: { op: sentOk ? "ack" : "nack", id: n.id },
      });
    } catch {
      // Ignore transient errors
    } finally {
      notifyingIds.delete(n.id);
    }
  }
}

function applySnapshot(next: Record<string, unknown>): void {
  if (!next) return;
  if (Array.isArray((next as unknown as DashboardSnapshot).tasks)) {
    const full = next as unknown as DashboardSnapshotWithUu;
    if (typeof full.serverTime === "number") {
      clockDriftMs = full.serverTime - Date.now();
    }
    snapshot = {
      ...full,
      push: full.push ?? snapshot?.push,
    };
  } else if (snapshot) {
    let changed = false;
    let updated = snapshot;
    if ("uu" in next && next.uu) {
      updated = { ...updated, uu: next.uu as UuSnapshot };
      changed = true;
    }
    if ("push" in next && next.push) {
      updated = { ...updated, push: next.push as PushSnapshot };
      changed = true;
    }
    if (!changed) return;
    snapshot = updated;
  } else {
    return;
  }

  if (snapshot?.push?.config && !pushDraftDirty) {
    pushDraft = { ...snapshot.push.config };
  }

  void drainPendingNotifications(snapshot);

  const activeEl = document.activeElement;
  if (
    activeEl &&
    ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName)
  ) {
    scheduleNextPoll();
    return;
  }
  render();
  scheduleNextPoll();
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  const hasActive = Boolean(
    snapshot &&
      (snapshot.summary.running > 0 || snapshot.summary.queued > 0),
  );
  const hasPendingNotifs = Boolean(
    snapshot && (snapshot.pendingNotifications?.length ?? 0) > 0,
  );
  if (document.hidden && !hasActive && !hasPendingNotifs) return;
  const delay = document.hidden ? 4000 : hasActive || hasPendingNotifs ? 1200 : 5000;
  pollTimer = window.setTimeout(() => {
    void pollOnce();
  }, delay);
}

async function pollOnce(): Promise<void> {
  const hasActive = Boolean(
    snapshot &&
      (snapshot.summary.running > 0 || snapshot.summary.queued > 0),
  );
  const hasPendingNotifs = Boolean(
    snapshot && (snapshot.pendingNotifications?.length ?? 0) > 0,
  );
  if (document.hidden && !hasActive && !hasPendingNotifs) return;
  await callAppTool("app_state", {});
  scheduleNextPoll();
}

function tickTimers(): void {
  if (!snapshot) return;
  for (const t of snapshot.tasks) {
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
    applySnapshot(result.structuredContent as Record<string, unknown>);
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

  await pollOnce();
  window.setInterval(tickTimers, 1000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void pollOnce();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && settingsOpen) {
      closeSettingsSheet();
      render();
    }
  });
}

void init();
