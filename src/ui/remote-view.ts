import type {
  UuAuditEntry,
  UuDeviceInfo,
  UuPendingRequest,
  UuShell,
  UuSnapshot,
} from "../uu/types.js";
import { icons } from "./icons.js";

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function platformTag(platform: string): string {
  const p = platform.toLowerCase();
  if (p.includes("mac") || p.includes("darwin")) return "Mac";
  if (p.includes("linux")) return "Linux";
  return "Win";
}

function defaultShell(platform: string): UuShell {
  const p = platform.toLowerCase();
  if (p.includes("mac") || p.includes("darwin")) return "zsh";
  if (p.includes("linux")) return "bash";
  return "powershell";
}

function decisionLabel(d: UuAuditEntry["decision"]): { text: string; cls: string } {
  switch (d) {
    case "allowed":
      return { text: "已执行", cls: "ok" };
    case "approved":
      return { text: "已批准", cls: "ok" };
    case "pending":
      return { text: "待审批", cls: "warn" };
    case "rejected":
      return { text: "已拒绝", cls: "err" };
    case "denied":
      return { text: "已拦截", cls: "err" };
    case "timeout":
      return { text: "超时", cls: "err" };
    case "failed":
      return { text: "失败", cls: "err" };
  }
}

function confirmModeLabel(mode: UuSnapshot["settings"]["confirmMode"]): string {
  switch (mode) {
    case "allowlist":
      return "白名单免批";
    case "always":
      return "每次审批";
    case "off":
      return "免普通确认";
  }
}

export function renderRemoteSidebarBody(
  uu: UuSnapshot | undefined,
  selectedDeviceId: string | null,
  selectedSession: string,
): string {
  if (!uu) {
    return `
      <div class="thread-list">
        <div class="thread-empty">正在探测 UU 远程状态...</div>
      </div>
    `;
  }

  const devices = uu.devices || [];
  const activeDev =
    devices.find((d) => d.deviceId === selectedDeviceId) || devices[0] || null;
  const sessions = activeDev
    ? uu.sessionsByDevice[activeDev.deviceId] || []
    : [];

  return `
    <div class="thread-list">
      <div class="thread-group-label">
        <span>远端设备 (${devices.length})</span>
        <button id="uuRefreshBtn" class="icon-btn" title="刷新设备列表">${icons.refresh(12)}</button>
      </div>
      ${
        devices.length === 0
          ? `<div class="thread-empty">${esc(uu.reason || "暂无在线或已绑定设备")}</div>`
          : devices
              .map((d: UuDeviceInfo) => {
                const active = activeDev?.deviceId === d.deviceId;
                return `
                  <button class="thread-item ${active ? "active" : ""}" data-uu-device="${esc(d.deviceId)}">
                    <div class="thread-top">
                      <div class="thread-name-wrap">
                        <span class="dot ${d.isOnline ? "completed" : "cancelled"}"></span>
                        <span class="thread-title">${esc(d.deviceName)}</span>
                      </div>
                      <span class="engine-badge ${platformTag(d.platform) === "Mac" ? "claude" : "codex"}">${platformTag(d.platform)}</span>
                    </div>
                    <div class="thread-meta">
                      <span>${d.isOnline ? "在线" : "离线"} · ${esc(d.deviceId.slice(0, 8))}</span>
                      <span>${d.allowed ? "白名单" : "需审批"}</span>
                    </div>
                  </button>
                `;
              })
              .join("")
      }

      ${
        activeDev
          ? `<div class="thread-group-label">
              <span>终端会话 (${sessions.length})</span>
              <button id="uuNewSessionBtn" class="icon-btn" title="新建远端终端会话">${icons.plus(12)}</button>
            </div>
            ${
              sessions.length === 0
                ? `<div class="thread-empty">执行命令时将自动创建 <code>${esc(selectedSession)}</code></div>`
                : sessions
                    .map(
                      (s) => `
                        <button class="thread-item ${selectedSession === s.name ? "active" : ""}" data-uu-session="${esc(s.name)}">
                          <div class="thread-top">
                            <div class="thread-name-wrap">
                              <span class="dot ${s.managed ? "completed" : ""}"></span>
                              <span class="thread-title">${esc(s.name)}</span>
                            </div>
                            ${s.managed ? `<span class="pill ok" style="font-size:9.5px;padding:0 5px">托管</span>` : ""}
                          </div>
                          ${s.shell ? `<div class="thread-meta"><span>${esc(s.shell)}</span></div>` : ""}
                        </button>
                      `,
                    )
                    .join("")
            }`
          : ""
      }
    </div>

    <div class="sidebar-footer">
      <div class="footer-health">
        <span class="footer-stat">
          <span class="dot ${uu.settings.enabled ? "ok" : "warn"}"></span>
          <span>${uu.settings.enabled ? "远程已启用" : "远程已关闭"}</span>
        </span>
        <span class="footer-stat">· ${uu.settings.readOnly ? "只读" : confirmModeLabel(uu.settings.confirmMode)}</span>
      </div>
      <button class="icon-btn" data-open-settings title="远程安全与策略设置">${icons.settings(14)}</button>
    </div>
  `;
}

export function renderRemoteSettingsSheet(uu: UuSnapshot | undefined): string {
  if (!uu) {
    return `<div class="thread-empty">UU 远程模块尚未就绪</div>`;
  }

  return `
    <div class="sheet-section">
      <div class="sheet-section-title">连接状态</div>
      <div class="quota-meter">
        <div class="quota-meter-head">
          <span style="display:inline-flex;align-items:center;gap:6px">
            <span class="dot ${uu.available ? "ok" : "warn"}"></span>
            <strong>网易 UU 远程</strong>
          </span>
          <span style="color:var(--cx-muted)">${uu.available ? `v${esc(uu.version || "?")} 在线` : "未就绪"}</span>
        </div>
        ${uu.reason ? `<div style="font-size:11px;color:var(--cx-muted)">${esc(uu.reason)}</div>` : ""}
      </div>
    </div>

    <div class="sheet-section">
      <div class="sheet-section-title">安全开关</div>
      <div class="setting-row">
        <div class="setting-label">
          <strong>启用远程终端</strong>
          <span>允许模型与面板在远端设备执行命令</span>
        </div>
        <button id="uuToggleEnabledBtn" class="switch ${uu.settings.enabled ? "on" : ""}" role="switch" aria-checked="${uu.settings.enabled}">
          <span class="switch-thumb"></span>
        </button>
      </div>
      <div class="setting-row">
        <div class="setting-label">
          <strong>只读保护模式</strong>
          <span>开启后禁止执行写入或销毁会话命令</span>
        </div>
        <button id="uuToggleReadOnlyBtn" class="switch ${uu.settings.readOnly ? "danger-on" : ""}" role="switch" aria-checked="${uu.settings.readOnly}">
          <span class="switch-thumb"></span>
        </button>
      </div>
      <div class="setting-row">
        <div class="setting-label">
          <strong>白名单免所有审批</strong>
          <span>白名单设备跳过普通写操作与高危命令确认</span>
        </div>
        <button id="uuToggleSkipConfirmBtn" class="switch ${uu.settings.skipConfirmForAllowlist ? "on" : ""}" role="switch" aria-checked="${uu.settings.skipConfirmForAllowlist}">
          <span class="switch-thumb"></span>
        </button>
      </div>
    </div>

    <div class="sheet-section">
      <div class="sheet-section-title">命令审批策略</div>
      <select id="uuConfirmModeSelect" class="select-compact" style="width:100%">
        <option value="allowlist" ${uu.settings.confirmMode === "allowlist" ? "selected" : ""}>仅白名单设备免批（推荐）</option>
        <option value="always" ${uu.settings.confirmMode === "always" ? "selected" : ""}>每次写操作均需人工批准</option>
        <option value="off" ${uu.settings.confirmMode === "off" ? "selected" : ""}>关闭普通确认（高危命令仍拦截）</option>
      </select>
    </div>

    <div class="sheet-actions">
      <button id="uuSheetRefreshBtn" class="btn" style="flex:1">${icons.refresh(13)} 刷新设备与会话</button>
    </div>
  `;
}

function renderPendingCard(p: UuPendingRequest): string {
  return `
    <div class="uu-pending-card ${p.dangerous ? "dangerous" : ""}">
      <div class="uu-pending-head">
        <span class="pill ${p.dangerous ? "err" : "warn"}">${p.dangerous ? `${icons.alertTriangle(11)} 高危拦截` : "待批准"}</span>
        <strong>${esc(p.deviceName)}</strong>
        <span style="font-size:11px;color:var(--cx-muted)">${esc(p.action)} · 会话 ${esc(p.session)} (${esc(p.shell)})</span>
      </div>
      <div style="font-size:11.5px;color:var(--cx-muted)">${esc(p.reason)}</div>
      ${p.command ? `<pre class="uu-cmd-preview">${esc(p.command)}</pre>` : ""}
      <div class="uu-pending-actions">
        <button class="btn primary" data-uu-act="approve" data-pending-id="${esc(p.id)}">${icons.check(12)} 批准执行</button>
        ${
          !p.dangerous
            ? `<button class="btn" data-uu-act="approve-allow" data-pending-id="${esc(p.id)}">${icons.shield(12)} 批准并加白名单</button>`
            : ""
        }
        <button class="btn danger" data-uu-act="reject" data-pending-id="${esc(p.id)}">${icons.x(12)} 拒绝</button>
      </div>
    </div>
  `;
}

export function renderRemoteStage(
  uu: UuSnapshot | undefined,
  selectedDeviceId: string | null,
  selectedSession: string,
  busy: boolean,
): string {
  if (!uu) {
    return `
      <main class="stage">
        <div class="welcome-stage">
          <div class="welcome-inner">
            <div class="welcome-hero">
              <h2>正在连接 UU 远程模块...</h2>
              <div class="welcome-status-line">等待服务端状态初始化</div>
            </div>
          </div>
        </div>
      </main>
    `;
  }

  const devices = uu.devices || [];
  const activeDev =
    devices.find((d) => d.deviceId === selectedDeviceId) || devices[0] || null;
  const pending = uu.pending || [];
  const auditItems = activeDev
    ? (uu.audit || []).filter((a) => a.deviceId === activeDev.deviceId)
    : uu.audit || [];
  const shellDefault = activeDev ? defaultShell(activeDev.platform) : "powershell";
  const canExecute =
    uu.available &&
    uu.settings.enabled &&
    !uu.settings.readOnly &&
    Boolean(activeDev?.isOnline) &&
    !busy;

  return `
    <main class="stage">
      <div class="stage-header">
        <div class="stage-header-left">
          ${
            activeDev
              ? `<div class="stage-title-row">
                   <span class="dot ${activeDev.isOnline ? "completed" : "cancelled"}"></span>
                   <h1 class="stage-title">${esc(activeDev.deviceName)}</h1>
                   <span class="engine-badge ${platformTag(activeDev.platform) === "Mac" ? "claude" : "codex"}">${platformTag(activeDev.platform)}</span>
                 </div>
                 <div class="stage-subtitle">
                   <span>${esc(activeDev.platform)} · ${esc(activeDev.deviceId)}</span>
                   <span>·</span>
                   <span style="color:${activeDev.allowed ? "var(--cx-green)" : "var(--cx-amber)"}">${activeDev.allowed ? (uu.settings.skipConfirmForAllowlist ? "白名单免审批" : "白名单已授权") : "未在白名单"}</span>
                 </div>`
              : `<div class="stage-title-row">
                   <span class="dot ${uu.available ? "ok" : "warn"}"></span>
                   <h1 class="stage-title">UU 远程终端</h1>
                 </div>
                 <div class="stage-subtitle">${uu.available ? "已连接" : "未就绪"}</div>`
          }
        </div>
        <div class="stage-actions">
          ${
            activeDev
              ? `<button id="uuToggleAllowBtn" class="btn ${activeDev.allowed ? "" : "primary"}" data-device-id="${esc(activeDev.deviceId)}">${activeDev.allowed ? "移出白名单" : "加入白名单"}</button>
                 <button id="uuKillSessionBtn" class="btn danger" data-device-id="${esc(activeDev.deviceId)}" title="关闭当前会话 ${esc(selectedSession)}">关闭会话</button>`
              : ""
          }
          <button class="btn" data-open-settings>${icons.sliders(12)} 策略</button>
          <button id="uuStageRefreshBtn" class="icon-btn" title="刷新设备与状态">${icons.refresh(14)}</button>
        </div>
      </div>

      <div class="timeline" id="uuTimelineScroll">
        <div class="stage-content">
          ${
            !uu.available
              ? `<div class="error-banner"><strong>UU 远程未就绪：</strong>${esc(uu.reason || "请确认本机已安装并登录网易 UU 远程客户端")}</div>`
              : !uu.settings.enabled
                ? `<div class="warn-banner"><strong>远程总开关已关闭：</strong>点击右上角「策略」或左下角设置打开「启用远程终端」，即可远程执行命令。</div>`
                : ""
          }

          ${
            pending.length > 0
              ? `<div style="display:flex;flex-direction:column;gap:8px">
                  <div class="sheet-section-title" style="padding:0 2px">待你批准的操作 (${pending.length})</div>
                  ${pending.map(renderPendingCard).join("")}
                </div>`
              : ""
          }

          <section class="steps-panel">
            <div class="steps-panel-head" style="cursor:default">
              <span class="steps-panel-head-left">${icons.terminal(13)} 远端执行与审计轨迹 · ${auditItems.length} 条记录</span>
              <span style="font-weight:500">会话: <code>${esc(selectedSession)}</code></span>
            </div>
            <div class="steps-panel-body" style="max-height:none">
              ${
                auditItems.length === 0
                  ? `<div class="step-row"><span class="txt" style="color:var(--cx-muted)">暂无远程命令记录。在下方输入命令直接执行，或让总指挥调用 <code>uu_term</code>。</span></div>`
                  : auditItems
                      .slice(0, 30)
                      .map((a) => {
                        const badge = decisionLabel(a.decision);
                        return `
                          <div class="uu-audit-item">
                            <div class="uu-audit-meta">
                              <div class="uu-audit-meta-left">
                                <span class="pill ${badge.cls}" style="font-size:10px;padding:0 5px">${badge.text}</span>
                                <span>[${esc(a.source)}] ${esc(a.action)} · ${esc(a.session || "-")}</span>
                              </div>
                              <div class="uu-audit-meta-right">
                                ${typeof a.exitCode === "number" ? `<span>exit=${a.exitCode}</span>` : ""}
                                ${typeof a.durationMs === "number" ? `<span>${a.durationMs}ms</span>` : ""}
                                <span>${new Date(a.ts).toLocaleTimeString()}</span>
                              </div>
                            </div>
                            ${a.command ? `<div class="uu-audit-cmd">$ ${esc(a.command)}</div>` : ""}
                            ${a.outputPreview ? `<pre class="uu-audit-out">${esc(a.outputPreview)}</pre>` : ""}
                            ${a.reason && a.decision !== "allowed" && a.decision !== "approved" ? `<div style="font-size:11px;color:var(--cx-muted)">${esc(a.reason)}</div>` : ""}
                          </div>
                        `;
                      })
                      .join("")
              }
            </div>
          </section>
        </div>
      </div>

      <div class="composer-dock">
        <div class="composer-dock-inner">
          <div class="composer-box">
            <textarea id="uuCmdInput" rows="2" ${canExecute ? "" : "disabled"} placeholder="${
              !uu.available
                ? "UU 远程不可用..."
                : !uu.settings.enabled
                  ? "请先在「策略」中开启远程终端总开关..."
                  : uu.settings.readOnly
                    ? "只读模式已开启，禁止执行写入命令..."
                    : !activeDev?.isOnline
                      ? "当前设备离线..."
                      : "输入要在远端执行的命令...（Ctrl+Enter 执行）"
            }"></textarea>
            <div class="composer-toolbar">
              <div class="composer-pills">
                <select id="uuShellSelect" class="select-compact">
                  <option value="powershell" ${shellDefault === "powershell" ? "selected" : ""}>PowerShell</option>
                  <option value="cmd" ${shellDefault === "cmd" ? "selected" : ""}>CMD</option>
                  <option value="zsh" ${shellDefault === "zsh" ? "selected" : ""}>zsh</option>
                  <option value="bash" ${shellDefault === "bash" ? "selected" : ""}>bash</option>
                </select>
                <input id="uuSessionInput" class="input-compact" type="text" value="${esc(selectedSession)}" placeholder="会话名" style="width:120px" />
              </div>
              <button id="uuRunCmdBtn" class="btn primary" ${canExecute ? "" : "disabled"}>${icons.terminal(13)} ${busy ? "执行中..." : "执行命令"}</button>
            </div>
          </div>
        </div>
      </div>
    </main>
  `;
}
