import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const pluginRoot = path.resolve(import.meta.dirname, "..");
const serverPath = path.join(pluginRoot, "dist", "server.cjs");
const waitScriptPath = path.join(pluginRoot, "dist", "wait.cjs");
const hookScriptPath = path.join(pluginRoot, "dist", "hook.cjs");
const conptyExePath = path.join(pluginRoot, "dist", "uu-conpty.exe");

class McpTestClient {
  constructor(dataDir, extraEnv = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.proc = spawn("node", [serverPath, `--data-dir=${dataDir}`], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...extraEnv },
    });
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      const lines = this.buf.split(/\r?\n/);
      this.buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      }
    });
    this.proc.stderr.on("data", (d) => {
      process.stderr.write(`[server stderr] ${d.toString()}`);
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Request timeout: ${method}`));
        }
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n",
    );
  }

  async close() {
    const closed = new Promise((resolve) => {
      this.proc.once("close", resolve);
    });
    try {
      this.proc.stdin.end();
    } catch { }
    const timer = setTimeout(() => {
      try {
        this.proc.kill();
      } catch { }
    }, 1500);
    await closed;
    clearTimeout(timer);
  }
}

function createMockUuCli(dir) {
  const statePath = path.join(dir, "mock-uu-state.json");
  const scriptPath = path.join(dir, "mock-uuyc-cli.mjs");
  fs.writeFileSync(
    statePath,
    JSON.stringify({ sessions: { dev_win_1: [], dev_mac_1: [] } }),
    "utf8",
  );
  const mockSrc = `
import fs from "node:fs";
const stateFile = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);

function readState() {
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}
function writeState(s) {
  fs.writeFileSync(stateFile, JSON.stringify(s), "utf8");
}

function main() {
  if (args[0] === "status") {
    console.log(JSON.stringify({
      success: true,
      data: {
        appVersion: "4.48.4-mock",
        isLoggedIn: true,
        serviceStatus: "running",
        networkStatus: "connected",
      },
    }));
    process.exit(0);
  }

  if (args[0] === "device" && args[1] === "list") {
    console.log(JSON.stringify({
      success: true,
      data: {
        items: [
          { deviceId: "dev_win_1", deviceName: "MockWinPC", platform: "Windows", isOnline: true, lastSeen: null },
          { deviceId: "dev_mac_1", deviceName: "MockMac", platform: "macOS", isOnline: true, lastSeen: null },
        ],
        total: 2,
      },
    }));
    process.exit(0);
  }

  if (args[0] === "term") {
    const dIdx = args.indexOf("-d");
    const devId = dIdx >= 0 ? args[dIdx + 1] : "";
    const sub = args[dIdx + 2];
    const st = readState();
    const list = st.sessions[devId] || [];

    if (sub === "ls") {
      console.log("[连接] 初始化连接\\n[连接] 优化连接路径\\n" + JSON.stringify({ success: true, data: { items: list, total: list.length } }));
      process.exit(0);
    }
    if (sub === "has") {
      const name = args[dIdx + 3];
      process.exit(list.some((x) => x.name === name) ? 0 : 1);
    }
    if (sub === "kill") {
      const name = args[dIdx + 3];
      st.sessions[devId] = list.filter((x) => x.name !== name);
      writeState(st);
      process.exit(0);
    }
    if (sub === "rename") {
      const oldN = args[dIdx + 3];
      const newN = args[dIdx + 4];
      st.sessions[devId] = list.map((x) => (x.name === oldN ? { ...x, name: newN } : x));
      writeState(st);
      process.exit(0);
    }
    if (sub === "new" || sub === "attach") {
      const name = args[dIdx + 3] || "orch-default";
      const sIdx = args.indexOf("--shell");
      const shell = sIdx >= 0 ? args[sIdx + 1] : "powershell";
      if (sub === "new" && !list.some((x) => x.name === name)) {
        list.push({ name, shell, active: true });
        st.sessions[devId] = list;
        writeState(st);
      }
      process.stdout.write("\\x1b[32mMock UU Terminal Ready\\x1b[0m\\r\\nPS C:\\\\> ");
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        const lines = buf.split(/[\\r\\n]+/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          process.stdout.write(line + "\\r\\n");
          const probeMatch = line.match(/READY_([0-9a-f]+)__/);
          if (probeMatch) {
            process.stdout.write("__UU_READY_" + probeMatch[1] + "__\\r\\nPS C:\\\\> ");
            continue;
          }
          const beginMatch = line.match(/BEGIN_([0-9a-f]+)__/);
          const b64Match = line.match(/FromBase64String\\('([^']+)'\\)|printf '%s' '([^']+)'/);
          if (beginMatch) {
            const reqId = beginMatch[1];
            let decoded = "";
            if (b64Match) {
              const b64 = b64Match[1] || b64Match[2] || "";
              decoded = Buffer.from(b64, "base64").toString("utf8").replace(/^\\ufeff/, "");
            }
            let out = "OK";
            let ec = 0;
            if (decoded.includes("中文测试OK")) out = "中文测试OK";
            else if (decoded.includes("FAIL_CODE_7")) { out = "err7"; ec = 7; }
            process.stdout.write("__UU_BEGIN_" + reqId + "__\\r\\n");
            process.stdout.write(out + "\\r\\n");
            process.stdout.write("__UU_END_" + reqId + "_" + ec + "__\\r\\nPS C:\\\\> ");
          }
        }
      });
      return;
    }
  }
  process.exit(1);
}
main();
`;
  fs.writeFileSync(scriptPath, mockSrc, "utf8");
  return scriptPath;
}

async function runUuOfflineSuite() {
  const uuTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "uu-orch-verify-"));
  const mockCliPath = createMockUuCli(uuTempDir);
  const missingDataDir = path.join(uuTempDir, "data-missing");
  const mockDataDir = path.join(uuTempDir, "data-mock");

  try {
    // 1. Missing CLI graceful degradation
    const cMissing = new McpTestClient(missingDataDir, { UU_CLI_PATH: "" });
    try {
      await cMissing.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "uu-verify", version: "2.0.0" },
      });
      cMissing.notify("notifications/initialized", {});
      const devMissing = await cMissing.request("tools/call", {
        name: "uu_devices",
        arguments: { refresh: true },
      });
      assert.notEqual(devMissing.isError, true, "uu_devices must not set isError when CLI is missing");
      assert.equal(devMissing.structuredContent.available, false);
    } finally {
      await cMissing.close();
    }

    // 2. Full mock UU flow: disabled -> enabled -> pending -> approve+allowlist -> allowed -> dangerous pending -> readOnly deny
    const cMock = new McpTestClient(mockDataDir, {
      UU_CLI_PATH: mockCliPath,
      UU_PTY_MODE: "pipe",
    });
    try {
      await cMock.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "uu-verify", version: "2.0.0" },
      });
      cMock.notify("notifications/initialized", {});

      const devRes = await cMock.request("tools/call", {
        name: "uu_devices",
        arguments: { refresh: true },
      });
      assert.equal(
        devRes.structuredContent.available,
        true,
        `Expected available=true, got reason: ${devRes.structuredContent.reason}, cliPath: ${devRes.structuredContent.cliPath}`,
      );
      assert.equal(devRes.structuredContent.devices.length, 2);
      assert.equal(devRes.structuredContent.settings.enabled, false);

      // Default disabled blocks exec
      const disabledExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: { deviceId: "dev_win_1", action: "exec", command: "echo hi" },
      });
      assert.equal(disabledExec.structuredContent.ok, false);
      assert.equal(disabledExec.structuredContent.pending, undefined);

      // Enable UU remote
      await cMock.request("tools/call", {
        name: "app_uu_settings",
        arguments: { enabled: true },
      });

      // Non-allowlisted device queues pending
      const pendingExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: {
          deviceId: "dev_win_1",
          action: "exec",
          command: "Write-Output '中文测试OK'",
        },
      });
      assert.equal(pendingExec.structuredContent.ok, false);
      const pendingId = pendingExec.structuredContent.pending?.id;
      assert.ok(pendingId, "Expected pending approval id");

      // Approve and add to allowlist
      const approveRes = await cMock.request("tools/call", {
        name: "app_uu_act",
        arguments: {
          op: "approve",
          pendingId,
          alsoAllowDevice: true,
        },
      });
      assert.equal(approveRes.structuredContent.ok, true);
      assert.equal(
        approveRes.structuredContent.uu.devices.find((d) => d.deviceId === "dev_win_1")?.allowed,
        true,
      );

      // Subsequent safe exec on allowlisted device runs directly with UTF-8 + exit code
      const okExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: {
          deviceId: "dev_win_1",
          action: "exec",
          command: "Write-Output '中文测试OK'",
        },
      });
      assert.equal(okExec.structuredContent.ok, true);
      assert.equal(okExec.structuredContent.exitCode, 0);
      assert.ok(okExec.structuredContent.output.includes("中文测试OK"));

      // Non-zero exit code propagation
      const failExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: {
          deviceId: "dev_win_1",
          action: "exec",
          command: "FAIL_CODE_7",
        },
      });
      assert.equal(failExec.structuredContent.ok, false);
      assert.equal(failExec.structuredContent.exitCode, 7);

      // Dangerous command cannot be bypassed by allowlist when skipConfirmForAllowlist=false
      const dangerExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: {
          deviceId: "dev_win_1",
          action: "exec",
          command: "rm -rf /tmp/danger",
        },
      });
      assert.equal(dangerExec.structuredContent.ok, false);
      assert.equal(dangerExec.structuredContent.pending?.dangerous, true);

      // Enabling skipConfirmForAllowlist allows allowlisted dev_win_1 without approval,
      // while non-allowlisted dev_mac_1 still queues pending
      await cMock.request("tools/call", {
        name: "app_uu_settings",
        arguments: { skipConfirmForAllowlist: true },
      });
      const skipAllowExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: {
          deviceId: "dev_win_1",
          action: "exec",
          command: "rm -rf /tmp/safe_in_mock && Write-Output '中文测试OK'",
        },
      });
      assert.equal(skipAllowExec.structuredContent.ok, true);
      assert.equal(skipAllowExec.structuredContent.pending, undefined);

      const nonAllowExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: {
          deviceId: "dev_mac_1",
          action: "exec",
          command: "echo mac",
        },
      });
      assert.equal(nonAllowExec.structuredContent.ok, false);
      assert.ok(nonAllowExec.structuredContent.pending?.id);

      // readOnly hard-denies exec & kill, allows ls & read
      await cMock.request("tools/call", {
        name: "app_uu_settings",
        arguments: { readOnly: true },
      });
      const roExec = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: { deviceId: "dev_win_1", action: "exec", command: "echo no" },
      });
      assert.equal(roExec.structuredContent.ok, false);
      assert.equal(roExec.structuredContent.pending, undefined);

      const roLs = await cMock.request("tools/call", {
        name: "uu_term",
        arguments: { deviceId: "dev_win_1", action: "ls" },
      });
      assert.equal(roLs.structuredContent.ok, true);
      assert.ok(roLs.structuredContent.sessions.length >= 1);
    } finally {
      await cMock.close();
    }

    // 3. Windows real ConPTY helper contract check
    if (process.platform === "win32") {
      assert.ok(fs.existsSync(conptyExePath), "dist/uu-conpty.exe must exist on win32");
      const conptyOut = await new Promise((resolve, reject) => {
        const p = spawn(
          conptyExePath,
          ["120", "30", "C:\\Windows\\System32\\cmd.exe", "/c", "echo", "CONPTY_BRIDGE_OK"],
          { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
        );
        let stdout = "";
        p.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        p.on("error", reject);
        p.on("close", () => resolve(stdout));
        setTimeout(() => p.stdin.end(), 1500);
      });
      const events = conptyOut
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      assert.ok(events.some((e) => e.type === "ready"), "ConPTY must emit ready");
      const joinedData = events
        .filter((e) => e.type === "data")
        .map((e) => Buffer.from(e.b64, "base64").toString("utf8"))
        .join("");
      assert.ok(joinedData.includes("CONPTY_BRIDGE_OK"), "ConPTY must relay stdout");
      assert.ok(
        events.some((e) => e.type === "exit" && e.code === 0),
        "ConPTY must emit exit code 0",
      );
    }

    console.log("[UU] offline mock + policy + ConPTY verification OK");
  } finally {
    try {
      fs.rmSync(uuTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { }
  }
}

const fullCheck = process.argv.includes("--full");
const uuOnly = process.argv.includes("--uu");

if (uuOnly) {
  await runUuOfflineSuite();
} else {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-orch-test-"));
  const client = new McpTestClient(tempDataDir);
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-script", version: "2.0.0" },
    });
    client.notify("notifications/initialized", {});
    assert.ok(init.capabilities.tools, "Server must advertise tools");
    assert.ok(init.capabilities.resources, "Server must advertise resources");
    console.log("[1/6] initialize OK");

    const toolsList = await client.request("tools/list", {});
    const tools = toolsList.tools;
    assert.equal(tools.length, 18, `Expected 18 tools, got ${tools.length}`);
    for (const t of tools) {
      const fullName = `mcp_ai-orchestrator_hub_${t.name}`;
      assert.ok(
        fullName.length <= 64,
        `Tool name ${fullName} exceeds 64 chars (${fullName.length})`,
      );
    }
    const openDashTool = tools.find((t) => t.name === "open_dashboard");
    assert.equal(openDashTool._meta?.ui?.resourceUri, "ui://ai-orchestrator/dashboard.html");
    const dispatchTool = tools.find((t) => t.name === "dispatch_workers");
    assert.equal(dispatchTool._meta?.ui?.resourceUri, "ui://ai-orchestrator/inline.html");
    const resumeTool = tools.find((t) => t.name === "resume_worker");
    assert.deepEqual(resumeTool._meta?.ui?.visibility, ["model", "app"]);
    assert.equal(resumeTool._meta?.ui?.resourceUri, "ui://ai-orchestrator/inline.html");
    const uuTermTool = tools.find((t) => t.name === "uu_term");
    assert.equal(uuTermTool._meta?.ui?.resourceUri, "ui://ai-orchestrator/inline.html");
    const appNotifyTool = tools.find((t) => t.name === "app_notify");
    assert.ok(appNotifyTool, "Missing tool app_notify");
    assert.deepEqual(appNotifyTool._meta?.ui?.visibility, ["app"]);
    for (const reqName of [
      "uu_devices",
      "uu_term",
      "app_uu_state",
      "app_uu_act",
      "app_uu_settings",
      "app_notify",
    ]) {
      assert.ok(tools.some((t) => t.name === reqName), `Missing tool ${reqName}`);
    }
    console.log("[2/6] tools/list & <=64 char prefix checks OK (18 tools)");

    const resRead = await client.request("resources/read", {
      uri: "ui://ai-orchestrator/dashboard.html",
    });
    const html = resRead.contents?.[0]?.text || "";
    assert.equal(resRead.contents?.[0]?.mimeType, "text/html;profile=mcp-app");
    assert.ok(
      html.includes("workspace") &&
        html.includes("steps-panel") &&
        html.includes("followupInput") &&
        html.length > 5000,
      "Dashboard HTML must contain Codex-style layout and composer",
    );
    const inlineRead = await client.request("resources/read", {
      uri: "ui://ai-orchestrator/inline.html",
    });
    const inlineHtml = inlineRead.contents?.[0]?.text || "";
    assert.equal(inlineRead.contents?.[0]?.mimeType, "text/html;profile=mcp-app");
    assert.ok(
      inlineHtml.includes("il-card") &&
        inlineHtml.includes("app_notify") &&
        inlineHtml.length > 2000,
      "Inline HTML must contain compact inline card and app_notify bridge",
    );
    console.log(`[3/6] resources/read OK (dashboard ${html.length} B, inline ${inlineHtml.length} B)`);

    const envRes = await client.request("tools/call", {
      name: "codex_env",
      arguments: { refresh: true },
    });
    const envData = envRes.structuredContent.environment;
    assert.ok(envData.codexPath, "codexPath must be resolved");
    assert.equal(envData.loggedIn, true, "Codex must be logged in");
    assert.ok(envData.quota, "Must include Codex quota");
    assert.ok(envData.claude?.claudePath, "claudePath must be resolved");
    assert.equal(envData.claude?.configured, true, "Claude must be configured");
    assert.equal(envData.claude?.canAutoUse, true, "Claude must be usable");
    console.log(
      `[4/6] codex_env OK (GPT: ${envData.quota.health} | Claude: ${envData.claude.claudeVersion} @ ${envData.claude.baseUrl})`,
    );

    if (fullCheck) {
      const dispatchRes = await client.request("tools/call", {
        name: "dispatch_workers",
        arguments: {
          batchTitle: "Claude Smoke Verification",
          cwd: pluginRoot,
          tasks: [
            {
              name: "Claude Smoke Worker",
              engine: "claude",
              model: "claude-sonnet-5-5",
              effort: "low",
              mode: "read-only",
              steps: ["读取要求", "返回确认"],
              prompt:
                "Do not use any tools. Reply with '[STEP 1/2]'\n'[STEP 2/2]'\nCLAUDE_OK",
            },
          ],
        },
      });
      const taskId = dispatchRes.structuredContent.dispatchedTaskIds[0];
      assert.ok(taskId && taskId.startsWith("cld_"), "Expected cld_* taskId");

      let task = null;
      for (let i = 0; i < 3; i++) {
        const statusRes = await client.request("tools/call", {
          name: "workers_status",
          arguments: { taskIds: [taskId], waitSec: 30 },
        });
        task = statusRes.structuredContent.watchedTasks[0];
        if (task && !["queued", "running"].includes(task.status)) break;
      }
      assert.equal(
        task.status,
        "completed",
        `Expected completed, got ${task.status}: ${task.error}`,
      );
      assert.equal(task.progress, 100);
      console.log(`[5/6] live Claude dispatch OK (${taskId})`);
    } else {
      console.log("[5/6] skipped live LLM call (pass --full to run)");
    }
  } finally {
    await client.close();
    try {
      fs.rmSync(tempDataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    } catch { }
  }

  await runUuOfflineSuite();
  console.log("[6/7] UU Remote offline & ConPTY verification OK");

  await runCodexResilienceSuite();
  console.log("[7/7] Codex MSIX & model fallback verification OK");

  await runHookLifecycleSuite();
  console.log("[8/9] Watcher & hook lifecycle verification OK");

  await runAgyClaudeBackendSuite();
  console.log("[9/9] Antigravity CLI (agy) Claude dual-backend verification OK");
}

async function runCodexResilienceSuite() {
  const resTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-resilience-"));
  const staleCodexHome = path.join(resTempDir, "stale-codex-home");
  const staleDataDir = path.join(resTempDir, "stale-data");
  const mockCodexHome = path.join(resTempDir, "mock-codex-home");
  const mockDataDir = path.join(resTempDir, "mock-data");
  fs.mkdirSync(staleCodexHome, { recursive: true });
  fs.mkdirSync(mockCodexHome, { recursive: true });

  try {
    // 1. Stale config.toml MSIX path + retired default model healing
    fs.writeFileSync(
      path.join(staleCodexHome, "config.toml"),
      [
        'model = "gpt-5.4"',
        "CODEX_CLI_PATH = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_0.0.1.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe'",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(staleCodexHome, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.2-sol",
            display_name: "GPT-6.2-Sol",
            visibility: "list",
            supported_in_api: true,
          },
        ],
      }),
      "utf8",
    );

    const cStale = new McpTestClient(staleDataDir, {
      CODEX_HOME: staleCodexHome,
      CODEX_CLI_PATH: "",
    });
    try {
      await cStale.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "codex-resilience", version: "2.0.0" },
      });
      cStale.notify("notifications/initialized", {});
      const envRes = await cStale.request("tools/call", {
        name: "codex_env",
        arguments: { refresh: true },
      });
      assert.equal(
        envRes.structuredContent.settings.defaultModel,
        "gpt-6.2-sol",
        "Retired default model in config.toml must heal to accessible model",
      );

      if (process.platform === "win32") {
        let hasAppx = false;
        try {
          const { execFileSync } = await import("node:child_process");
          const out = execFileSync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "(Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation",
            ],
            { encoding: "utf8", windowsHide: true, timeout: 5000 },
          ).trim();
          hasAppx = Boolean(out);
        } catch {
          hasAppx = false;
        }
        if (hasAppx) {
          const resolved = envRes.structuredContent.environment.codexPath || "";
          assert.ok(
            resolved && fs.existsSync(resolved),
            `Resolved codexPath must exist, got: ${resolved}`,
          );
          assert.ok(
            /WindowsApps\\OpenAI\.Codex_/i.test(resolved),
            `Expected WindowsApps MSIX path instead of stale local fallback, got: ${resolved}`,
          );
          assert.ok(
            !/AppData\\Local\\OpenAI\\Codex\\bin/i.test(resolved),
            `Must not fall back to stale AppData\\Local\\OpenAI\\Codex\\bin, got: ${resolved}`,
          );
        }
      }
    } finally {
      await cStale.close();
    }

    // 2. Dispatch-time retired model rewrite + runtime model_not_in_accessible_catalog self-healing
    if (process.platform === "win32") {
      const cscCandidates = [
        "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
        "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
      ];
      const cscPath = cscCandidates.find((p) => fs.existsSync(p));
      assert.ok(cscPath, "csc.exe must exist to compile mock-codex.exe");

      const mockCsPath = path.join(resTempDir, "mock-codex.cs");
      const mockExePath = path.join(resTempDir, "mock-codex.exe");
      const mockCs = `
using System;
using System.IO;

class MockCodex {
  static int Main(string[] args) {
    string joined = string.Join(" ", args);
    if (Array.IndexOf(args, "--version") >= 0) {
      Console.WriteLine("codex-cli 0.171.0-mock");
      return 0;
    }
    if (Array.IndexOf(args, "login") >= 0) {
      Console.WriteLine("Logged in using ChatGPT");
      return 0;
    }
    string model = "";
    for (int i = 0; i < args.Length - 1; i++) {
      if (args[i] == "-m") {
        model = args[i + 1];
        break;
      }
    }
    if (model == "gpt-retired-runtime") {
      string codexHome = Environment.GetEnvironmentVariable("CODEX_HOME");
      if (!string.IsNullOrEmpty(codexHome)) {
        File.WriteAllText(
          Path.Combine(codexHome, "models_cache.json"),
          "{\\"models\\":[{\\"slug\\":\\"gpt-6.2-sol\\",\\"display_name\\":\\"GPT-6.2-Sol\\",\\"visibility\\":\\"list\\",\\"supported_in_api\\":true}]}"
        );
      }
      Console.WriteLine("{\\"type\\":\\"error\\",\\"message\\":\\"The 'gpt-retired-runtime' model is not supported when using Codex with a ChatGPT account. model_not_in_accessible_catalog\\"}");
      return 1;
    }
    Console.WriteLine("{\\"type\\":\\"thread.started\\",\\"thread_id\\":\\"th_mock_1\\"}");
    Console.WriteLine("{\\"type\\":\\"turn.started\\"}");
    Console.WriteLine("{\\"type\\":\\"item.completed\\",\\"item\\":{\\"id\\":\\"m1\\",\\"type\\":\\"agent_message\\",\\"text\\":\\"MODEL_USED:" + model + "\\"}}");
    Console.WriteLine("{\\"type\\":\\"turn.completed\\",\\"usage\\":{\\"input_tokens\\":10,\\"cached_input_tokens\\":0,\\"output_tokens\\":5,\\"reasoning_output_tokens\\":0}}");
    return 0;
  }
}
`;
      fs.writeFileSync(mockCsPath, mockCs, "utf8");
      const { execFileSync } = await import("node:child_process");
      execFileSync(
        cscPath,
        ["/nologo", "/optimize+", "/target:exe", `/out:${mockExePath}`, mockCsPath],
        { windowsHide: true },
      );

      fs.writeFileSync(
        path.join(mockCodexHome, "models_cache.json"),
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.2-sol",
              display_name: "GPT-6.2-Sol",
              visibility: "list",
              supported_in_api: true,
            },
            {
              slug: "gpt-retired-runtime",
              display_name: "GPT-Retired-Runtime",
              visibility: "list",
              supported_in_api: true,
            },
          ],
        }),
        "utf8",
      );

      const cMock = new McpTestClient(mockDataDir, {
        CODEX_HOME: mockCodexHome,
        CODEX_CLI_PATH: mockExePath,
      });
      try {
        await cMock.request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "codex-resilience-mock", version: "2.0.0" },
        });
        cMock.notify("notifications/initialized", {});

        const waitDone = async (taskId) => {
          let task = null;
          for (let i = 0; i < 6; i++) {
            const st = await cMock.request("tools/call", {
              name: "workers_status",
              arguments: { taskIds: [taskId], waitSec: 10 },
            });
            task = st.structuredContent.watchedTasks[0];
            if (task && !["queued", "running"].includes(task.status)) break;
          }
          return task;
        };

        // Task A: retired model slug passed at dispatch time
        const dispA = await cMock.request("tools/call", {
          name: "dispatch_workers",
          arguments: {
            batchTitle: "Retired Dispatch Model Test",
            cwd: pluginRoot,
            tasks: [
              {
                name: "Task A",
                engine: "codex",
                model: "gpt-5.4",
                mode: "read-only",
                prompt: "noop",
              },
            ],
          },
        });
        const taskAId = dispA.structuredContent.dispatchedTaskIds[0];
        const taskA = await waitDone(taskAId);
        assert.equal(taskA.status, "completed", `Task A failed: ${taskA?.error}`);
        assert.equal(taskA.model, "gpt-6.2-sol");
        assert.equal(taskA.finalMessage, "MODEL_USED:gpt-6.2-sol");

        // Task B: runtime model_not_in_accessible_catalog triggers refresh + retry
        const dispB = await cMock.request("tools/call", {
          name: "dispatch_workers",
          arguments: {
            batchTitle: "Runtime Model Catalog Retry Test",
            cwd: pluginRoot,
            tasks: [
              {
                name: "Task B",
                engine: "codex",
                model: "gpt-retired-runtime",
                mode: "read-only",
                prompt: "noop",
              },
            ],
          },
        });
        const taskBId = dispB.structuredContent.dispatchedTaskIds[0];
        const taskB = await waitDone(taskBId);
        assert.equal(taskB.status, "completed", `Task B failed: ${taskB?.error}`);
        assert.equal(taskB.model, "gpt-6.2-sol");
        assert.equal(taskB.finalMessage, "MODEL_USED:gpt-6.2-sol");

        const envAfter = await cMock.request("tools/call", {
          name: "codex_env",
          arguments: { refresh: true },
        });
        assert.equal(
          envAfter.structuredContent.environment.quota.cooldownUntil,
          null,
          "Model catalog error must not trigger rateLimitCooldownUntil",
        );

        // 3. Auto-notification lifecycle: pending -> claim -> lease lock -> nack -> re-claim -> ack
        const dispNotif = await cMock.request("tools/call", {
          name: "dispatch_workers",
          arguments: {
            batchTitle: "Auto Notification Test",
            cwd: pluginRoot,
            tasks: [
              {
                name: "Notif Worker",
                engine: "codex",
                model: "gpt-6.2-sol",
                mode: "read-only",
                prompt: "noop",
              },
            ],
          },
        });
        const notifBatchId = dispNotif.structuredContent.dispatchedBatchId;
        const notifId = `batch:${notifBatchId}`;

        // Wait >1200ms debounce after completion without calling workers_status
        let pendingNotif = null;
        for (let i = 0; i < 15; i++) {
          await new Promise((r) => setTimeout(r, 350));
          const st = await cMock.request("tools/call", {
            name: "app_state",
            arguments: {},
          });
          pendingNotif = (st.structuredContent.pendingNotifications || []).find(
            (n) => n.id === notifId,
          );
          if (pendingNotif) break;
        }
        assert.ok(pendingNotif, `Expected pending notification ${notifId}`);

        const claim1 = await cMock.request("tools/call", {
          name: "app_notify",
          arguments: { op: "claim", id: notifId },
        });
        assert.equal(claim1.structuredContent.claimed, true);
        assert.ok(
          typeof claim1.structuredContent.text === "string" &&
            claim1.structuredContent.text.length > 20 &&
            claim1.structuredContent.text.length < 600,
          `Expected concise notification text (<600 chars), got ${claim1.structuredContent.text?.length}`,
        );

        // Second claim while lease active must fail
        const claim2 = await cMock.request("tools/call", {
          name: "app_notify",
          arguments: { op: "claim", id: notifId },
        });
        assert.equal(claim2.structuredContent.claimed, false);

        // nack releases lease so re-claim succeeds
        await cMock.request("tools/call", {
          name: "app_notify",
          arguments: { op: "nack", id: notifId },
        });
        const claim3 = await cMock.request("tools/call", {
          name: "app_notify",
          arguments: { op: "claim", id: notifId },
        });
        assert.equal(claim3.structuredContent.claimed, true);

        // ack removes from pending and records in deliveredNotificationIds
        await cMock.request("tools/call", {
          name: "app_notify",
          arguments: { op: "ack", id: notifId },
        });
        const stAfterAck = await cMock.request("tools/call", {
          name: "app_state",
          arguments: {},
        });
        assert.equal(
          (stAfterAck.structuredContent.pendingNotifications || []).some(
            (n) => n.id === notifId,
          ),
          false,
        );
        assert.ok(
          (stAfterAck.structuredContent.deliveredNotificationIds || []).includes(notifId),
          "Expected acked notification id in deliveredNotificationIds",
        );

        // 4. Poll deduplication: workers_status(waitSec) suppresses duplicate pending notification
        const dispPolled = await cMock.request("tools/call", {
          name: "dispatch_workers",
          arguments: {
            batchTitle: "Poll Dedup Test",
            cwd: pluginRoot,
            tasks: [
              {
                name: "Polled Worker",
                engine: "codex",
                model: "gpt-6.2-sol",
                mode: "read-only",
                prompt: "noop",
              },
            ],
          },
        });
        const polledBatchId = dispPolled.structuredContent.dispatchedBatchId;
        const polledTaskId = dispPolled.structuredContent.dispatchedTaskIds[0];
        const polledDone = await waitDone(polledTaskId);
        assert.equal(polledDone.status, "completed");

        await new Promise((r) => setTimeout(r, 1500));
        const stAfterPoll = await cMock.request("tools/call", {
          name: "app_state",
          arguments: {},
        });
        assert.equal(
          (stAfterPoll.structuredContent.pendingNotifications || []).some(
            (n) => n.id === `batch:${polledBatchId}`,
          ),
          false,
          "workers_status polling must suppress duplicate notification",
        );

        // 5. Background watcher CLI (wait.cjs): dispatch -> watch -> completion -> .delivered & dedup
        assert.ok(fs.existsSync(waitScriptPath), "dist/wait.cjs must exist");
        const dispWatch = await cMock.request("tools/call", {
          name: "dispatch_workers",
          arguments: {
            batchTitle: "Watcher Wakeup Test",
            cwd: pluginRoot,
            tasks: [
              {
                name: "Watched Worker",
                engine: "codex",
                model: "gpt-6.2-sol",
                mode: "read-only",
                prompt: "noop",
              },
            ],
          },
        });
        const watchBatchId = dispWatch.structuredContent.dispatchedBatchId;
        const watchId = dispWatch.structuredContent.watchId;
        const watchCommand = dispWatch.structuredContent.watchCommand;
        assert.ok(watchId && typeof watchId === "string", "Expected watchId on dispatch_workers");
        assert.ok(
          typeof watchCommand === "string" &&
            watchCommand.includes("wait.cjs") &&
            watchCommand.includes(watchId),
          `Expected watchCommand containing wait.cjs and watchId, got: ${watchCommand}`,
        );

        const runWaitCli = (wId, timeoutSec = 20) =>
          new Promise((resolve, reject) => {
            const p = spawn(
              "node",
              [waitScriptPath, "--data-dir", mockDataDir, "--watch", wId, "--timeout", String(timeoutSec)],
              { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
            );
            let out = "";
            let err = "";
            const timer = setTimeout(() => {
              try { p.kill(); } catch { }
              reject(new Error(`wait.cjs timed out for ${wId}: ${err}`));
            }, (timeoutSec + 5) * 1000);
            p.stdout.on("data", (d) => { out += d.toString("utf8"); });
            p.stderr.on("data", (d) => { err += d.toString("utf8"); });
            p.once("close", (code) => {
              clearTimeout(timer);
              resolve({ code, stdout: out, stderr: err });
            });
          });

        const waitRes = await runWaitCli(watchId, 20);
        assert.equal(waitRes.code, 0, `wait.cjs exited ${waitRes.code}: ${waitRes.stderr}`);
        assert.ok(
          waitRes.stdout.includes("[AI Orchestrator]"),
          `Expected [AI Orchestrator] summary on stdout, got: ${waitRes.stdout}`,
        );
        const deliveredMarker = path.join(mockDataDir, "watches", `${watchId}.delivered`);
        assert.ok(fs.existsSync(deliveredMarker), "Expected .delivered marker after wait.cjs exit");

        await new Promise((r) => setTimeout(r, 1500));
        const stAfterWatcher = await cMock.request("tools/call", {
          name: "app_state",
          arguments: {},
        });
        assert.equal(
          (stAfterWatcher.structuredContent.pendingNotifications || []).some(
            (n) => n.id === `batch:${watchBatchId}`,
          ),
          false,
          "Watcher delivery must suppress duplicate UI pending notification",
        );

        // 6. Already-completed batch: wait.cjs exits immediately (< 2s)
        const fastStart = Date.now();
        const fastRes = await runWaitCli(watchId, 20);
        const fastElapsedMs = Date.now() - fastStart;
        assert.equal(fastRes.code, 0);
        assert.ok(
          fastElapsedMs < 2000,
          `Already-completed wait.cjs should exit < 2s, took ${fastElapsedMs}ms`,
        );

        // 7. resume_worker returns watchId & watchCommand and writes .done.json
        const watchedTaskId = dispWatch.structuredContent.dispatchedTaskIds[0];
        const resResume = await cMock.request("tools/call", {
          name: "resume_worker",
          arguments: {
            taskId: watchedTaskId,
            prompt: "follow-up check",
          },
        });
        const resumeWatchId = resResume.structuredContent.watchId;
        const resumeWatchCmd = resResume.structuredContent.watchCommand;
        assert.ok(resumeWatchId && resumeWatchId.startsWith("resume_"));
        assert.ok(
          typeof resumeWatchCmd === "string" && resumeWatchCmd.includes(resumeWatchId),
          `Expected resume watchCommand, got: ${resumeWatchCmd}`,
        );
        const resumeWaitRes = await runWaitCli(resumeWatchId, 20);
        assert.equal(resumeWaitRes.code, 0);
        assert.ok(
          fs.existsSync(path.join(mockDataDir, "watches", `${resumeWatchId}.done.json`)),
          "Expected .done.json for resumed worker",
        );
      } finally {
        await cMock.close();
      }
    }
  } finally {
    try {
      fs.rmSync(resTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { }
  }
}

async function runHookLifecycleSuite() {
  assert.ok(fs.existsSync(hookScriptPath), "dist/hook.cjs must exist");
  const hookJsonPath = path.join(pluginRoot, "hooks.json");
  assert.ok(fs.existsSync(hookJsonPath), "hooks.json must exist at plugin root");
  const parsedHooksJson = JSON.parse(fs.readFileSync(hookJsonPath, "utf8"));
  assert.ok(parsedHooksJson["ai-orchestrator-wakeup-guard"]?.PostToolUse);
  assert.ok(parsedHooksJson["ai-orchestrator-wakeup-guard"]?.PreInvocation);
  assert.ok(parsedHooksJson["ai-orchestrator-wakeup-guard"]?.Stop);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-hook-verify-"));
  const watchesDir = path.join(tmpDir, "watches");
  fs.mkdirSync(watchesDir, { recursive: true });

  const invokeHook = (payload) =>
    new Promise((resolve, reject) => {
      const p = spawn("node", [hookScriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, PLUGIN_DATA: tmpDir },
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => { out += d.toString("utf8"); });
      p.stderr.on("data", (d) => { err += d.toString("utf8"); });
      p.once("close", (code) => {
        if (code !== 0) {
          reject(new Error(`hook.cjs exited ${code}: ${err}`));
          return;
        }
        try {
          resolve(JSON.parse(out.trim()));
        } catch (e) {
          reject(new Error(`Invalid hook JSON "${out}": ${e.message}`));
        }
      });
      p.stdin.end(JSON.stringify(payload));
    });

  try {
    const convA = "conv-hook-test-a";
    const watchA = "batch_hook_a";
    fs.writeFileSync(
      path.join(watchesDir, "latest-dispatch.json"),
      JSON.stringify({
        watchId: watchA,
        notifId: `batch:${watchA}`,
        kind: "batch",
        batchId: watchA,
        taskIds: ["gpt_1"],
        title: "Hook Test A",
        createdAt: Date.now(),
        timeoutSec: 600,
      }),
      "utf8",
    );

    // 1. PostToolUse for dispatch_workers binds conversation
    const postDisp = await invokeHook({
      hookEventName: "PostToolUse",
      conversationId: convA,
      toolCall: {
        id: "t1",
        name: "call_mcp_tool",
        args: { ServerName: "ai-orchestrator_hub", ToolName: "dispatch_workers" },
      },
    });
    assert.deepEqual(postDisp, {});

    // 2. Stop with fullyIdle: false does NOT block
    const stopNotIdle = await invokeHook({
      hookEventName: "Stop",
      conversationId: convA,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: false,
      continuationActive: false,
    });
    assert.deepEqual(stopNotIdle, {});

    // 3. Stop with fullyIdle: true when unwatched forces continuation once
    const stopIdle1 = await invokeHook({
      hookEventName: "Stop",
      conversationId: convA,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stopIdle1.decision, "continue");
    assert.ok(typeof stopIdle1.reason === "string" && stopIdle1.reason.includes("watchCommand"));

    // 4. Second Stop (reminded=true) or continuationActive=true returns {} (no loop)
    const stopIdle2 = await invokeHook({
      hookEventName: "Stop",
      conversationId: convA,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    });
    assert.deepEqual(stopIdle2, {});

    const stopCont = await invokeHook({
      hookEventName: "Stop",
      conversationId: convA,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: true,
    });
    assert.deepEqual(stopCont, {});

    // 5. PostToolUse for run_command with wait.cjs marks watched=true -> Stop allows stop
    const convB = "conv-hook-test-b";
    const watchB = "batch_hook_b";
    fs.writeFileSync(
      path.join(watchesDir, "latest-dispatch.json"),
      JSON.stringify({
        watchId: watchB,
        notifId: `batch:${watchB}`,
        kind: "batch",
        batchId: watchB,
        taskIds: ["gpt_2"],
        title: "Hook Test B",
        createdAt: Date.now(),
        timeoutSec: 600,
      }),
      "utf8",
    );
    await invokeHook({
      hookEventName: "PostToolUse",
      conversationId: convB,
      toolCall: {
        id: "t2",
        name: "call_mcp_tool",
        args: { ServerName: "ai-orchestrator_hub", ToolName: "dispatch_workers" },
      },
    });
    await invokeHook({
      hookEventName: "PostToolUse",
      conversationId: convB,
      toolCall: {
        id: "t3",
        name: "run_command",
        args: { CommandLine: `node "C:/x/dist/wait.cjs" --data-dir "${tmpDir}" --watch "${watchB}"` },
      },
    });
    const stopWatched = await invokeHook({
      hookEventName: "Stop",
      conversationId: convB,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    });
    assert.deepEqual(stopWatched, {});

    // 6. PreInvocation injects systemMessage once when .done.json exists without .delivered
    fs.writeFileSync(
      path.join(watchesDir, `${watchB}.done.json`),
      JSON.stringify({
        watchId: watchB,
        summaryText: "[AI Orchestrator] Hook Test B done summary",
      }),
      "utf8",
    );
    const pre1 = await invokeHook({
      hookEventName: "PreInvocation",
      conversationId: convB,
      invocationNum: 1,
    });
    assert.equal(
      pre1.injectSteps?.[0]?.systemMessage?.systemMessage,
      "[AI Orchestrator] Hook Test B done summary",
    );
    const pre2 = await invokeHook({
      hookEventName: "PreInvocation",
      conversationId: convB,
      invocationNum: 1,
    });
    assert.deepEqual(pre2, {});
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { }
  }
}

async function runAgyClaudeBackendSuite() {
  if (process.platform !== "win32") return;
  const agyTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-claude-verify-"));
  const agyDataDir = path.join(agyTempDir, "data");

  try {
    const cscCandidates = [
      "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
      "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
    ];
    const cscPath = cscCandidates.find((p) => fs.existsSync(p));
    assert.ok(cscPath, "csc.exe must exist to compile mock-agy.exe");

    const mockCsPath = path.join(agyTempDir, "mock-agy.cs");
    const mockExePath = path.join(agyTempDir, "mock-agy.exe");
    const mockCs = `
using System;

class MockAgy {
  static int Main(string[] args) {
    if (args.Length > 0 && args[0] == "--version") {
      Console.WriteLine("1.5.25-mock");
      return 0;
    }
    if (args.Length > 0 && args[0] == "models") {
      Console.WriteLine("Fetching available models...");
      Console.WriteLine("gemini-4-neon-high\\tGemini 4 Neon (High)");
      Console.WriteLine("claude-opus-5-5-low\\tClaude Opus 5.5 (Low)");
      Console.WriteLine("claude-opus-5-5-medium\\tClaude Opus 5.5 (Medium)");
      Console.WriteLine("claude-opus-5-5-high\\tClaude Opus 5.5 (High)");
      Console.WriteLine("claude-sonnet-5-5-low\\tClaude Sonnet 5.5 (Low)");
      Console.WriteLine("claude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (Medium)");
      Console.WriteLine("claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)");
      return 0;
    }
    if (args.Length > 0 && args[0] == "usage") {
      Console.WriteLine("Gemini Models\\tWeekly Limit Remaining\\t93%\\t2026-12-13T03:21:15Z");
      Console.WriteLine("Claude and GPT models\\tWeekly Limit Remaining\\t77%\\t2026-12-13T11:42:52Z");
      Console.WriteLine("Claude and GPT models\\tFive Hour Limit Remaining\\t100%\\t1970-01-01T00:00:00Z");
      return 0;
    }
    string prompt = "";
    string model = "";
    string mode = "";
    string resumeId = "";
    for (int i = 0; i < args.Length - 1; i++) {
      if (args[i] == "-p") prompt = args[i + 1];
      else if (args[i] == "--model") model = args[i + 1];
      else if (args[i] == "--mode") mode = args[i + 1];
      else if (args[i] == "--resume") resumeId = args[i + 1];
    }
    string convId = string.IsNullOrEmpty(resumeId) ? "conv-agy-mock-1" : resumeId;
    if (prompt.Contains("SIMULATE_AGY_QUOTA_ERR")) {
      Console.WriteLine("{\\"event\\":\\"init\\",\\"conversation_id\\":\\"" + convId + "\\",\\"init\\":{\\"model\\":\\"" + model + "\\"}}");
      Console.WriteLine("{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"" + convId + "\\",\\"status\\":\\"ERROR\\",\\"error\\":\\"429 quota limit reached\\"}}");
      return 1;
    }
    Console.WriteLine("{\\"event\\":\\"init\\",\\"conversation_id\\":\\"" + convId + "\\",\\"init\\":{\\"model\\":\\"" + model + "\\",\\"permission_mode\\":\\"request-review\\"}}");
    Console.WriteLine("{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"" + convId + "\\",\\"step_index\\":1,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"tool\\",\\"tool_name\\":\\"read_file\\",\\"tool_info\\":{\\"name\\":\\"read_file\\",\\"parameters\\":{\\"Path\\":\\"package.json\\"}}}}");
    Console.WriteLine("{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"" + convId + "\\",\\"step_index\\":2,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"AGY_OK:\\"}}");
    string resp = "AGY_OK:" + model + ":" + mode + ":" + (string.IsNullOrEmpty(resumeId) ? "new" : "resumed:" + resumeId);
    Console.WriteLine("{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"" + convId + "\\",\\"step_index\\":2,\\"state\\":\\"DONE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"" + model + "\\"}}");
    Console.WriteLine("{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"" + convId + "\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"" + resp + "\\",\\"duration_seconds\\":0.4,\\"num_turns\\":1,\\"usage\\":{\\"input_tokens\\":1000,\\"output_tokens\\":20,\\"thinking_tokens\\":0,\\"cache_read_tokens\\":2000,\\"total_tokens\\":1020}}}");
    return 0;
  }
}
`;
    fs.writeFileSync(mockCsPath, mockCs, "utf8");
    const { execFileSync } = await import("node:child_process");
    execFileSync(
      cscPath,
      ["/nologo", "/optimize+", "/target:exe", `/out:${mockExePath}`, mockCsPath],
      { windowsHide: true },
    );

    const cAgy = new McpTestClient(agyDataDir, {
      AGY_CLI_PATH: mockExePath,
    });
    try {
      await cAgy.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "agy-verify", version: "2.0.0" },
      });
      cAgy.notify("notifications/initialized", {});

      // 1. codex_env detects agy as default activeBackend & parses 5h/7d quota
      const envRes = await cAgy.request("tools/call", {
        name: "codex_env",
        arguments: { refresh: true },
      });
      const cl = envRes.structuredContent.environment.claude;
      assert.equal(cl.backendSetting, "auto");
      assert.equal(cl.activeBackend, "agy");
      assert.equal(cl.canAutoUse, true);
      assert.equal(cl.agy.available, true);
      assert.equal(cl.agy.quota.primary.remainingPercent, 100);
      assert.equal(cl.agy.quota.primary.resetsAt, null, "Epoch 0 reset must map to null");
      assert.equal(cl.agy.quota.secondary.remainingPercent, 77);
      assert.ok(cl.agy.rawSlugs.includes("claude-sonnet-5-5-low"));

      const waitDone = async (taskId) => {
        let task = null;
        for (let i = 0; i < 8; i++) {
          const st = await cAgy.request("tools/call", {
            name: "workers_status",
            arguments: { taskIds: [taskId], waitSec: 10 },
          });
          task = st.structuredContent.watchedTasks[0];
          if (task && !["queued", "running"].includes(task.status)) break;
        }
        return task;
      };

      // 2. Dispatch Claude task -> routes to agy with claude-sonnet-5-5-low & --mode plan
      const disp = await cAgy.request("tools/call", {
        name: "dispatch_workers",
        arguments: {
          batchTitle: "AGY Mock Test",
          cwd: pluginRoot,
          tasks: [
            {
              name: "AGY Worker",
              engine: "claude",
              model: "claude-sonnet-5-5",
              effort: "low",
              mode: "read-only",
              prompt: "hello agy",
            },
          ],
        },
      });
      const tid = disp.structuredContent.dispatchedTaskIds[0];
      const doneTask = await waitDone(tid);
      assert.equal(doneTask.status, "completed", `AGY task failed: ${doneTask?.error}`);
      assert.equal(doneTask.claudeBackend, "agy");
      assert.equal(doneTask.threadId, "conv-agy-mock-1");
      assert.equal(doneTask.costUsd, 0);
      assert.equal(doneTask.usage.inputTokens, 3000);
      assert.equal(doneTask.usage.cachedInputTokens, 2000);
      assert.equal(doneTask.usage.outputTokens, 20);
      assert.equal(doneTask.finalMessage, "AGY_OK:claude-sonnet-5-5-low:plan:new");

      // 3. resume_worker passes --resume <conversation_id>
      await cAgy.request("tools/call", {
        name: "resume_worker",
        arguments: {
          taskId: tid,
          prompt: "follow up",
          notify: false,
        },
      });
      const resumed = await waitDone(tid);
      assert.equal(resumed.status, "completed");
      assert.equal(
        resumed.finalMessage,
        "AGY_OK:claude-sonnet-5-5-low:plan:resumed:conv-agy-mock-1",
      );

      // 4. Switching claudeBackend setting between claude-cli and auto
      const swCli = await cAgy.request("tools/call", {
        name: "app_settings",
        arguments: { claudeBackend: "claude-cli" },
      });
      assert.equal(swCli.structuredContent.settings.claudeBackend, "claude-cli");
      if (swCli.structuredContent.environment.claude.cli.configured) {
        assert.equal(swCli.structuredContent.environment.claude.activeBackend, "claude-cli");
      }
      const swAuto = await cAgy.request("tools/call", {
        name: "app_settings",
        arguments: { claudeBackend: "auto" },
      });
      assert.equal(swAuto.structuredContent.environment.claude.activeBackend, "agy");

      // 5. Quota failure on agy sets agy.cooldownUntil without cooling down cli
      await cAgy.request("tools/call", {
        name: "app_settings",
        arguments: { routingStrategy: "claude-only", autoFallback: false },
      });
      const dispErr = await cAgy.request("tools/call", {
        name: "dispatch_workers",
        arguments: {
          batchTitle: "AGY Quota Cooldown Test",
          cwd: pluginRoot,
          tasks: [
            {
              name: "AGY Quota Err",
              engine: "claude",
              model: "claude-sonnet-5-5",
              effort: "low",
              mode: "read-only",
              prompt: "SIMULATE_AGY_QUOTA_ERR",
            },
          ],
        },
      });
      const errTask = await waitDone(dispErr.structuredContent.dispatchedTaskIds[0]);
      assert.equal(errTask.status, "failed");
      const envAfterErr = await cAgy.request("tools/call", {
        name: "codex_env",
        arguments: { refresh: false },
      });
      assert.ok(
        envAfterErr.structuredContent.environment.claude.agy.cooldownUntil > Date.now(),
        "AGY quota failure must set agy.cooldownUntil",
      );
      assert.equal(
        envAfterErr.structuredContent.environment.claude.cli.cooldownUntil,
        null,
        "AGY quota failure must not cool down cli backend",
      );
    } finally {
      await cAgy.close();
    }
  } finally {
    try {
      fs.rmSync(agyTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { }
  }
}
