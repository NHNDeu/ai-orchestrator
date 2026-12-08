import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const stateFile = ${JSON.stringify(statePath)};
const vfsRoot = ${JSON.stringify(path.join(dir, "mock-remote-fs"))};
const args = process.argv.slice(2);

function vfsPath(remotePath) {
  const norm = remotePath.replace(/^[A-Za-z]:[\\\\/]+/, "").replace(/^\\/+/, "").replace(/[\\\\/]+/g, path.sep);
  return path.join(vfsRoot, norm);
}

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
      let currentCwd = devId === "dev_mac_1" ? "/Users/mock" : "C:\\\\Users\\\\mock";
      let chunkedB64 = "";
      let pendingTimer = null;
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        if (chunk.includes("\\x03")) {
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            pendingTimer = null;
          }
          process.stdout.write("^C\\r\\nPS " + currentCwd + "> ");
          return;
        }
        buf += chunk;
        const lines = buf.split(/[\\r\\n]+/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          process.stdout.write(line + "\\r\\n");
          const probeMatch = line.match(/READY_([0-9a-f]+)__/);
          if (probeMatch) {
            process.stdout.write("__UU_READY_" + probeMatch[1] + "__\\r\\nPS " + currentCwd + "> ");
            continue;
          }
          const appendPsMatch = line.match(/AppendAllText\\(\\$__u_b,\\s*'([^']+)'\\)/);
          if (appendPsMatch) {
            chunkedB64 += appendPsMatch[1];
            continue;
          }
          const appendShMatch = line.match(/printf '%s' '([^']+)' >> "\\$__u_b"/);
          if (appendShMatch) {
            chunkedB64 += appendShMatch[1];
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
            } else if (chunkedB64) {
              decoded = Buffer.from(chunkedB64, "base64").toString("utf8").replace(/^\\ufeff/, "");
              chunkedB64 = "";
            }
            const cdMatch = decoded.match(/^\\s*cd\\s+([^\\r\\n]+)/i);
            if (cdMatch) {
              currentCwd = cdMatch[1].trim().replace(/^['"]|['"]$/g, "");
            }
            const emitDone = (out, ec) => {
              const cwdB64 = Buffer.from(currentCwd, "utf8").toString("base64");
              process.stdout.write("__UU_BEGIN_" + reqId + "__\\r\\n");
              if (out) process.stdout.write(out + "\\r\\n");
              process.stdout.write("__UU_END_" + reqId + "_" + ec + "_" + cwdB64 + "__\\r\\nPS " + currentCwd + "> ");
            };
            const fileMetaMatch = decoded.match(/^# UU_FILE_META:([a-z_]+):([A-Za-z0-9+/=]+)/m);
            if (fileMetaMatch) {
              const fop = fileMetaMatch[1];
              const fp = JSON.parse(Buffer.from(fileMetaMatch[2], "base64").toString("utf8"));
              let fjson = {};
              if (fop === "stat") {
                const realP = vfsPath(fp.path);
                if (!fs.existsSync(realP)) {
                  fjson = { exists: false };
                } else {
                  const st = fs.statSync(realP);
                  const isDir = st.isDirectory();
                  fjson = {
                    exists: true,
                    isDirectory: isDir,
                    size: isDir ? 0 : st.size,
                    mtimeMs: Math.round(st.mtimeMs),
                    ...(isDir ? {} : { sha256: crypto.createHash("sha256").update(fs.readFileSync(realP)).digest("hex") }),
                  };
                }
              } else if (fop === "list") {
                const realP = vfsPath(fp.path);
                if (!fs.existsSync(realP)) {
                  fjson = { exists: false, entries: [], truncated: false };
                } else {
                  const isDir = fs.statSync(realP).isDirectory();
                  const entries = isDir
                    ? fs.readdirSync(realP).sort().map((name) => {
                        const st = fs.statSync(path.join(realP, name));
                        return { name, isDirectory: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtimeMs: Math.round(st.mtimeMs) };
                      })
                    : [];
                  fjson = { exists: true, isDirectory: isDir, entries, truncated: false };
                }
              } else if (fop === "read") {
                const realP = vfsPath(fp.path);
                if (!fs.existsSync(realP)) {
                  fjson = { exists: false };
                } else if (fs.statSync(realP).isDirectory()) {
                  fjson = { exists: true, isDirectory: true, error: "Target is a directory" };
                } else {
                  const full = fs.readFileSync(realP);
                  const off = Math.min(full.length, Math.max(0, fp.offset || 0));
                  const slice = full.subarray(off, off + (fp.length || 65536));
                  fjson = {
                    exists: true,
                    isDirectory: false,
                    totalBytes: full.length,
                    offset: off,
                    length: slice.length,
                    b64: slice.toString("base64"),
                    sha256: crypto.createHash("sha256").update(slice).digest("hex"),
                  };
                }
              } else if (fop === "write_chunk") {
                const realTp = vfsPath(fp.tempPath);
                fs.mkdirSync(path.dirname(realTp), { recursive: true });
                const buf = Buffer.from(fp.b64 || "", "base64");
                if (fp.append) fs.appendFileSync(realTp, buf);
                else fs.writeFileSync(realTp, buf);
                fjson = { ok: true, written: buf.length };
              } else if (fop === "finalize_write") {
                const realTp = vfsPath(fp.tempPath);
                const realDst = vfsPath(fp.targetPath);
                const buf = fs.readFileSync(realTp);
                const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
                if (fp.expectedSha256 && actualSha !== fp.expectedSha256) {
                  fs.unlinkSync(realTp);
                  fjson = { ok: false, error: "SHA-256 mismatch" };
                } else if (fp.mode === "create" && fs.existsSync(realDst)) {
                  fs.unlinkSync(realTp);
                  fjson = { ok: false, error: "Target file already exists (mode=create)" };
                } else {
                  fs.mkdirSync(path.dirname(realDst), { recursive: true });
                  if (fp.mode === "append" && fs.existsSync(realDst)) {
                    fs.appendFileSync(realDst, buf);
                    fs.unlinkSync(realTp);
                  } else {
                    fs.renameSync(realTp, realDst);
                  }
                  fjson = { ok: true, size: buf.length, sha256: actualSha };
                }
              }
              emitDone("__UU_FJSON_START__" + JSON.stringify(fjson) + "__UU_FJSON_END__", 0);
              continue;
            }
            if (decoded.includes("SLEEP_LONG")) {
              process.stdout.write("__UU_BEGIN_" + reqId + "__\\r\\nSTARTED_LONG\\r\\n");
              pendingTimer = setTimeout(() => {
                pendingTimer = null;
                const cwdB64 = Buffer.from(currentCwd, "utf8").toString("base64");
                process.stdout.write("FINISHED_LONG\\r\\n__UU_END_" + reqId + "_0_" + cwdB64 + "__\\r\\n");
              }, 8000);
              continue;
            }
            if (decoded.includes("BIG_OUTPUT_300K")) {
              const big = "A".repeat(310000) + "\\nTAIL_MARKER_OK";
              emitDone(big, 0);
              continue;
            }
            if (decoded.includes("BIG_SCRIPT_MARKER")) {
              emitDone("BIG_SCRIPT_OK:" + decoded.length, 0);
              continue;
            }
            let out = "OK";
            let ec = 0;
            if (decoded.includes("中文测试OK")) out = "中文测试OK";
            else if (decoded.includes("PRINT_CWD")) out = "CWD=" + currentCwd;
            else if (decoded.includes("FAIL_CODE_7")) { out = "err7"; ec = 7; }
            emitDone(out, ec);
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

      // Non-allowlisted device queues pending with full command + deviceName + jobId + watchCommand
      const pendingExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: {
          device: "dev_win_1",
          command: "Write-Output '中文测试OK'",
        },
      });
      assert.equal(pendingExec.structuredContent.ok, false);
      assert.equal(pendingExec.structuredContent.status, "pending_approval");
      const pendingObj = pendingExec.structuredContent.pending;
      assert.ok(pendingObj?.id, "Expected pending approval id");
      assert.equal(pendingObj.deviceName, "MockWinPC", "Pending must include deviceName");
      assert.equal(pendingObj.command, "Write-Output '中文测试OK'", "Pending must include command");
      assert.ok(pendingObj.expiresAt > Date.now(), "Pending must include future expiresAt");
      assert.ok(pendingExec.structuredContent.watchCommand?.includes("wait.cjs"), "Pending must include watchCommand");
      const pendingId = pendingObj.id;
      const pendingJobId = pendingObj.jobId;

      // Deduplication: repeating same command returns the exact same pendingId
      const dupExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: {
          device: "dev_win_1",
          command: "Write-Output '中文测试OK'",
        },
      });
      assert.equal(dupExec.structuredContent.pending?.id, pendingId, "Duplicate pending must deduplicate");

      // uu_approval returns full approval card payload
      const approvalCard = await cMock.request("tools/call", {
        name: "uu_approval",
        arguments: { pendingId },
      });
      assert.equal(approvalCard.structuredContent.ok, true);
      assert.equal(approvalCard.structuredContent.viewType, "uu_approval");
      assert.equal(approvalCard.structuredContent.pending?.command, "Write-Output '中文测试OK'");

      // Approve and add to allowlist: returns real output preview, exitCode, and writes watch done file
      const approveRes = await cMock.request("tools/call", {
        name: "app_uu_act",
        arguments: {
          op: "approve",
          pendingId,
          alsoAllowDevice: true,
        },
      });
      assert.equal(approveRes.structuredContent.ok, true);
      assert.equal(approveRes.structuredContent.jobId, pendingJobId);
      assert.equal(approveRes.structuredContent.exitCode, 0);
      assert.ok(
        approveRes.structuredContent.output?.includes("中文测试OK"),
        "Approve response must return actual output preview",
      );
      assert.equal(
        approveRes.structuredContent.uu.devices.find((d) => d.deviceId === "dev_win_1")?.allowed,
        true,
      );

      // Verify wait.cjs wakes immediately for completed uu_<jobId> with metadata-only summary
      const watchOut = await new Promise((resolve, reject) => {
        const p = spawn(
          process.execPath,
          [waitScriptPath, "--data-dir", mockDataDir, "--watch", `uu_${pendingJobId}`, "--timeout", "10"],
          { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );
        let out = "";
        p.stdout.on("data", (d) => { out += d.toString("utf8"); });
        p.on("error", reject);
        p.on("close", (code) => {
          if (code === 0) resolve(out);
          else reject(new Error(`wait.cjs exited with code ${code}: ${out}`));
        });
      });
      assert.ok(watchOut.includes(pendingJobId), "wait.cjs must report jobId");
      assert.ok(!watchOut.includes("中文测试OK"), "wait.cjs wake-up must NOT embed untrusted remote stdout");

      // Auto-device resolution (no device parameter needed when single online allowlisted device exists)
      // + Persistent session cwd preserved across two calls
      const cdExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { command: "cd D:\\Workspace\\Repo" },
      });
      assert.equal(cdExec.structuredContent.ok, true);
      assert.equal(cdExec.structuredContent.deviceId, "dev_win_1");
      assert.equal(cdExec.structuredContent.cwd, "D:\\Workspace\\Repo");

      const pwdExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { device: "MockWin", command: "PRINT_CWD" },
      });
      assert.equal(pwdExec.structuredContent.ok, true);
      assert.ok(pwdExec.structuredContent.output.includes("CWD=D:\\Workspace\\Repo"));

      // Large output >300KB must complete cleanly (fixes 256KB BEGIN eviction hang)
      const bigOutExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { command: "BIG_OUTPUT_300K" },
      });
      assert.equal(bigOutExec.structuredContent.ok, true);
      assert.equal(bigOutExec.structuredContent.truncated, true);
      assert.ok(
        bigOutExec.structuredContent.output.includes("TAIL_MARKER_OK"),
        "Head/tail truncation must preserve tail marker on >300KB output",
      );

      // Large script >4KB chunked transfer must succeed
      const bigScript = "# BIG_SCRIPT_MARKER\n" + "# " + "x".repeat(4500) + "\nWrite-Output 'BIG_SCRIPT_MARKER'";
      const bigScriptExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { command: bigScript },
      });
      assert.equal(bigScriptExec.structuredContent.ok, true);
      assert.ok(bigScriptExec.structuredContent.output.includes("BIG_SCRIPT_OK:"));

      // Async long command (waitMs=400) transitions to running -> cancel keeps session alive for next command
      const longExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { command: "SLEEP_LONG", waitMs: 400 },
      });
      assert.equal(longExec.structuredContent.ok, true);
      assert.equal(longExec.structuredContent.status, "running");
      const longJobId = longExec.structuredContent.jobId;
      assert.ok(longJobId, "Running job must return jobId");

      const cancelRes = await cMock.request("tools/call", {
        name: "uu_job",
        arguments: { op: "cancel", jobId: longJobId },
      });
      assert.equal(cancelRes.structuredContent.ok, true);
      assert.equal(cancelRes.structuredContent.status, "cancelled");

      // Session stays healthy after cancel
      const afterCancelExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { command: "Write-Output '中文测试OK'" },
      });
      assert.equal(afterCancelExec.structuredContent.ok, true);
      assert.ok(afterCancelExec.structuredContent.output.includes("中文测试OK"));

      // Legacy uu_term compatibility + non-zero exit code propagation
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

      // Tightened policy: dangerous command CANNOT be bypassed even when skipConfirmForAllowlist=true
      await cMock.request("tools/call", {
        name: "app_uu_settings",
        arguments: { skipConfirmForAllowlist: true },
      });
      const dangerExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: {
          device: "dev_win_1",
          command: "rm -rf /tmp/danger",
        },
      });
      assert.equal(dangerExec.structuredContent.ok, false);
      assert.equal(dangerExec.structuredContent.status, "pending_approval");
      assert.equal(dangerExec.structuredContent.pending?.dangerous, true);
      const dangerPendingId = dangerExec.structuredContent.pending.id;

      // P2: uu_file write + stat + list + read (UTF-8 + offset pagination)
      const fileWriteRes = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: {
          op: "write",
          path: "D:\\proj\\hello.txt",
          content: "你好UU远程文件传输-0123456789",
        },
      });
      assert.equal(fileWriteRes.structuredContent.ok, true);
      assert.ok(fileWriteRes.structuredContent.sha256, "uu_file write must return sha256");

      const fileStatRes = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: { op: "stat", path: "D:\\proj\\hello.txt" },
      });
      assert.equal(fileStatRes.structuredContent.ok, true);
      assert.equal(fileStatRes.structuredContent.exists, true);
      assert.equal(fileStatRes.structuredContent.sha256, fileWriteRes.structuredContent.sha256);

      const fileListRes = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: { op: "list", path: "D:\\proj" },
      });
      assert.equal(fileListRes.structuredContent.ok, true);
      assert.ok(fileListRes.structuredContent.entries.some((e) => e.name === "hello.txt"));

      const fileReadRes = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: { op: "read", path: "D:\\proj\\hello.txt" },
      });
      assert.equal(fileReadRes.structuredContent.ok, true);
      assert.equal(fileReadRes.structuredContent.content, "你好UU远程文件传输-0123456789");
      assert.equal(fileReadRes.structuredContent.eof, true);

      // P2: uu_file push & pull with local files + SHA-256 verification
      const localSrc = path.join(uuTempDir, "push-src.bin");
      const localDst = path.join(uuTempDir, "pull-dst.bin");
      const samplePayload = Buffer.from("PUSH_PULL_VERIFY_" + "Z".repeat(70000), "utf8");
      fs.writeFileSync(localSrc, samplePayload);
      const pushRes = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: { op: "push", path: "D:\\proj\\transferred.bin", localPath: localSrc },
      });
      assert.equal(pushRes.structuredContent.ok, true);
      assert.equal(pushRes.structuredContent.size, samplePayload.length);

      const pullRes = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: { op: "pull", path: "D:\\proj\\transferred.bin", localPath: localDst },
      });
      assert.equal(pullRes.structuredContent.ok, true);
      assert.equal(pullRes.structuredContent.sha256, pushRes.structuredContent.sha256);
      assert.deepEqual(fs.readFileSync(localDst), samplePayload);

      // P2: uu_devices alias & default
      const aliasRes = await cMock.request("tools/call", {
        name: "uu_devices",
        arguments: { op: "alias", device: "dev_win_1", alias: "家里主力机" },
      });
      assert.equal(aliasRes.structuredContent.ok, true);
      const aliasExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { device: "家里主力机", command: "Write-Output '中文测试OK'" },
      });
      assert.equal(aliasExec.structuredContent.ok, true);
      assert.equal(aliasExec.structuredContent.deviceId, "dev_win_1");

      // P2: High-risk system path write triggers dangerous pending + fires mobile webhook push
      const pushHits = [];
      const webhookServer = http.createServer((req, res) => {
        let body = "";
        req.on("data", (d) => { body += d.toString("utf8"); });
        req.on("end", () => {
          pushHits.push(body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ok":true}');
        });
      });
      await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
      const whPort = webhookServer.address().port;
      try {
        await cMock.request("tools/call", {
          name: "app_push",
          arguments: {
            op: "save",
            enabled: true,
            channel: "webhook",
            webhookUrl: `http://127.0.0.1:${whPort}/uu-alert`,
          },
        });
        const sysWriteRes = await cMock.request("tools/call", {
          name: "uu_file",
          arguments: {
            op: "write",
            path: "C:\\Windows\\system_test.ini",
            content: "danger=1",
          },
        });
        assert.equal(sysWriteRes.structuredContent.ok, false);
        assert.equal(sysWriteRes.structuredContent.status, "pending_approval");
        assert.equal(sysWriteRes.structuredContent.pending?.dangerous, true);
        // Allow async best-effort webhook push to arrive
        await new Promise((r) => setTimeout(r, 350));
        assert.ok(pushHits.length >= 1, "High-risk UU pending must trigger configured webhook push");
      } finally {
        webhookServer.close();
      }

      // P2: 30-minute temporary trust on non-allowlisted dev_mac_1
      const macPending = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: {
          device: "dev_mac_1",
          command: "echo mac",
        },
      });
      assert.equal(macPending.structuredContent.ok, false);
      const macPendingId = macPending.structuredContent.pending?.id;
      assert.ok(macPendingId);

      const trustApprove = await cMock.request("tools/call", {
        name: "app_uu_act",
        arguments: { op: "approve", pendingId: macPendingId, trustMinutes: 30 },
      });
      assert.equal(trustApprove.structuredContent.ok, true);

      // Subsequent normal command on dev_mac_1 runs directly under temporary trust
      const trustedExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { device: "dev_mac_1", command: "Write-Output '中文测试OK'" },
      });
      assert.equal(trustedExec.structuredContent.ok, true);

      // High-risk command on trusted dev_mac_1 STILL requires manual approval
      const trustedDanger = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { device: "dev_mac_1", command: "rm -rf /tmp/never_bypass" },
      });
      assert.equal(trustedDanger.structuredContent.ok, false);
      assert.equal(trustedDanger.structuredContent.pending?.dangerous, true);

      // Revoking trust restores approval requirement for normal commands on dev_mac_1
      await cMock.request("tools/call", {
        name: "app_uu_act",
        arguments: { op: "revoke_trust", deviceId: "dev_mac_1" },
      });
      const afterRevokeExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { device: "dev_mac_1", command: "echo after_revoke" },
      });
      assert.equal(afterRevokeExec.structuredContent.ok, false);
      assert.equal(afterRevokeExec.structuredContent.status, "pending_approval");

      // readOnly hard-denies exec & uu_file write, allows uu_file read & ls
      await cMock.request("tools/call", {
        name: "app_uu_settings",
        arguments: { readOnly: true },
      });
      const roFileRead = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: { op: "read", device: "dev_win_1", path: "D:\\proj\\hello.txt" },
      });
      assert.equal(roFileRead.structuredContent.ok, true);
      const roFileWrite = await cMock.request("tools/call", {
        name: "uu_file",
        arguments: { op: "write", device: "dev_win_1", path: "D:\\proj\\ro.txt", content: "x" },
      });
      assert.equal(roFileWrite.structuredContent.ok, false);
      assert.equal(roFileWrite.structuredContent.status, "denied");

      const roApprove = await cMock.request("tools/call", {
        name: "app_uu_act",
        arguments: { op: "approve", pendingId: dangerPendingId },
      });
      assert.equal(
        roApprove.structuredContent.ok,
        false,
        "Approving a pending write command after enabling readOnly must be rejected",
      );
      const roExec = await cMock.request("tools/call", {
        name: "uu_exec",
        arguments: { device: "dev_win_1", command: "echo no" },
      });
      assert.equal(roExec.structuredContent.ok, false);
      assert.equal(roExec.structuredContent.status, "denied");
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
    assert.equal(tools.length, 23, `Expected 23 tools, got ${tools.length}`);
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
    // Only uu_approval binds inline UI; normal UU tools emit zero UI cards
    const uuApprovalTool = tools.find((t) => t.name === "uu_approval");
    assert.equal(uuApprovalTool?._meta?.ui?.resourceUri, "ui://ai-orchestrator/inline.html");
    for (const noUiTool of ["uu_devices", "uu_exec", "uu_file", "uu_job", "uu_term"]) {
      const t = tools.find((x) => x.name === noUiTool);
      assert.ok(t, `Missing tool ${noUiTool}`);
      assert.equal(t._meta?.ui?.resourceUri, undefined, `${noUiTool} must not bind an inline UI card`);
    }
    const appNotifyTool = tools.find((t) => t.name === "app_notify");
    assert.ok(appNotifyTool, "Missing tool app_notify");
    assert.deepEqual(appNotifyTool._meta?.ui?.visibility, ["app"]);
    const appPushTool = tools.find((t) => t.name === "app_push");
    assert.ok(appPushTool, "Missing tool app_push");
    assert.deepEqual(appPushTool._meta?.ui?.visibility, ["app"]);
    for (const reqName of [
      "uu_devices",
      "uu_exec",
      "uu_file",
      "uu_job",
      "uu_approval",
      "uu_term",
      "app_uu_state",
      "app_uu_act",
      "app_uu_settings",
      "app_notify",
      "app_push",
    ]) {
      assert.ok(tools.some((t) => t.name === reqName), `Missing tool ${reqName}`);
    }
    console.log("[2/6] tools/list & <=64 char prefix checks OK (23 tools)");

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
  console.log("[9/10] Antigravity CLI (agy) Claude dual-backend verification OK");

  await runPushNotifySuite();
  console.log("[10/10] iPhone push notification (Bark/Webhook + hooks) verification OK");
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
  assert.ok(parsedHooksJson["ai-orchestrator-wakeup-guard"]?.PreToolUse);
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

async function runPushNotifySuite() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody = {};
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = { rawBody };
      }
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: parsedBody,
      });

      if (req.url === "/push") {
        if (parsedBody.device_key === "invalid_key") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: 400, message: "invalid device key" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, message: "success" }));
        return;
      }

      if (req.url === "/hook") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const pushTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-push-verify-"));
  const mcpDataDir = path.join(pushTempDir, "mcp-data");
  const hookDataDir = path.join(pushTempDir, "hook-data");
  fs.mkdirSync(path.join(hookDataDir, "watches"), { recursive: true });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitForCount = async (targetCount, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (received.length >= targetCount) return true;
      await sleep(50);
    }
    return received.length >= targetCount;
  };

  try {
    // 1. MCP app_push save / get / test + secret isolation checks
    const client = new McpTestClient(mcpDataDir);
    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "push-verify", version: "2.0.0" },
      });
      client.notify("notifications/initialized", {});

      const secretBarkTarget = `${baseUrl}/barkKeySecret_01/extraText`;
      const secretAuthHeader = "Bearer super-secret-token-xyz";

      const saveRes = await client.request("tools/call", {
        name: "app_push",
        arguments: {
          op: "save",
          enabled: true,
          channel: "bark",
          barkTarget: secretBarkTarget,
          barkLevel: "timeSensitive",
          barkGroup: "Antigravity",
          webhookAuthHeader: secretAuthHeader,
          minDurationSec: 15,
          notifyOnError: true,
          notifyOnAskQuestion: true,
        },
      });
      assert.equal(saveRes.structuredContent.ok, true);
      assert.equal(saveRes.structuredContent.push.configured, true);
      assert.equal(saveRes.structuredContent.push.config.barkTarget, secretBarkTarget);

      const getRes = await client.request("tools/call", {
        name: "app_push",
        arguments: { op: "get" },
      });
      assert.equal(getRes.structuredContent.push.config.barkTarget, secretBarkTarget);

      // Secret isolation: model-facing tools must NOT expose push secrets
      const dashRes = await client.request("tools/call", {
        name: "open_dashboard",
        arguments: {},
      });
      assert.equal(dashRes.structuredContent.push, undefined);
      assert.ok(!JSON.stringify(dashRes).includes("barkKeySecret_01"));
      assert.ok(!JSON.stringify(dashRes).includes("super-secret-token-xyz"));

      const envRes = await client.request("tools/call", {
        name: "codex_env",
        arguments: { refresh: false },
      });
      assert.equal(envRes.structuredContent.push, undefined);
      assert.ok(!JSON.stringify(envRes).includes("barkKeySecret_01"));

      // App-only app_state DOES include push snapshot
      const stateRes = await client.request("tools/call", {
        name: "app_state",
        arguments: {},
      });
      assert.equal(stateRes.structuredContent.push.configured, true);

      // Bark test push
      const barkTestRes = await client.request("tools/call", {
        name: "app_push",
        arguments: { op: "test" },
      });
      assert.equal(barkTestRes.structuredContent.ok, true);
      assert.equal(received.length, 1);
      assert.equal(received[0].method, "POST");
      assert.equal(received[0].url, "/push");
      assert.equal(received[0].body.device_key, "barkKeySecret_01");
      assert.equal(received[0].body.level, "timeSensitive");
      assert.equal(received[0].body.group, "Antigravity");
      assert.ok(received[0].body.title.includes("测试通知"));
      assert.ok(received[0].body.subtitle);
      assert.ok(received[0].body.body);

      // Bark error code 400 -> ok: false & persisted in push-status.json
      const errTestRes = await client.request("tools/call", {
        name: "app_push",
        arguments: {
          op: "test",
          channel: "bark",
          barkTarget: `${baseUrl}/invalid_key`,
        },
      });
      assert.equal(errTestRes.structuredContent.ok, false);
      assert.equal(errTestRes.structuredContent.testResult.ok, false);
      assert.ok(errTestRes.structuredContent.testResult.message.includes("invalid device key"));
      const savedStatus = JSON.parse(
        fs.readFileSync(path.join(mcpDataDir, "push-status.json"), "utf8"),
      );
      assert.equal(savedStatus.ok, false);
      assert.ok(savedStatus.message.includes("invalid device key"));

      // Webhook test push
      const hookTestRes = await client.request("tools/call", {
        name: "app_push",
        arguments: {
          op: "test",
          channel: "webhook",
          webhookUrl: `${baseUrl}/hook`,
          webhookAuthHeader: secretAuthHeader,
        },
      });
      assert.equal(hookTestRes.structuredContent.ok, true);
      const lastHookReq = received[received.length - 1];
      assert.equal(lastHookReq.url, "/hook");
      assert.equal(lastHookReq.headers.authorization, secretAuthHeader);
      assert.equal(lastHookReq.body.source, "antigravity");
      assert.equal(lastHookReq.body.event, "test");
    } finally {
      await client.close();
    }

    // 2. Hook lifecycle end-to-end push checks
    received.length = 0;
    fs.writeFileSync(
      path.join(hookDataDir, "push-notify.json"),
      JSON.stringify({
        enabled: true,
        channel: "bark",
        barkTarget: `${baseUrl}/hookBarkKey`,
        barkLevel: "timeSensitive",
        barkGroup: "Antigravity",
        minDurationSec: 15,
        notifyOnError: true,
        notifyOnAskQuestion: true,
        cooldownSec: 5,
      }),
      "utf8",
    );

    const invokePushHook = (payload, extraEnv = {}) =>
      new Promise((resolve, reject) => {
        const p = spawn("node", [hookScriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: { ...process.env, PLUGIN_DATA: hookDataDir, ...extraEnv },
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
          resolve(JSON.parse(out.trim()));
        });
        p.stdin.end(JSON.stringify(payload));
      });

    const projectDir = path.join(pushTempDir, "my-awesome-repo");
    fs.mkdirSync(projectDir, { recursive: true });
    const transcriptFile = path.join(pushTempDir, "transcript.jsonl");
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ type: "USER_INPUT", content: "implement push" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          content: "已完成 **Bark** 推送集成与测试验证。",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 2a. Short task (< 15s) does NOT push
    await invokePushHook({
      hookEventName: "PreInvocation",
      conversationId: "conv-short",
      invocationNum: 1,
      cwd: projectDir,
      lastUserInput: "quick question",
    });
    await invokePushHook({
      hookEventName: "Stop",
      conversationId: "conv-short",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
      cwd: projectDir,
      transcriptPath: transcriptFile,
    });
    await sleep(300);
    assert.equal(received.length, 0, "Short task (< minDurationSec) must not push");

    // 2b. Long task (> 15s) DOES push with project, user task & reply preview
    const pushStatePath = path.join(hookDataDir, "watches", "push-state.json");
    const st = JSON.parse(fs.readFileSync(pushStatePath, "utf8"));
    st["conv-long"] = {
      startedAt: Date.now() - 25_000,
      waitingBackground: false,
      cwd: projectDir,
      lastUserInput: "实现 iPhone 完成提醒功能",
      updatedAt: Date.now(),
    };
    fs.writeFileSync(pushStatePath, JSON.stringify(st), "utf8");

    await invokePushHook({
      hookEventName: "Stop",
      conversationId: "conv-long",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
      cwd: projectDir,
      transcriptPath: transcriptFile,
    });
    assert.ok(await waitForCount(1), "Long task Stop must trigger detached push");
    assert.ok(received[0].body.title.includes("任务完成"));
    assert.ok(received[0].body.subtitle.includes("my-awesome-repo"));
    assert.ok(received[0].body.body.includes("实现 iPhone 完成提醒功能"));
    assert.ok(received[0].body.body.includes("Bark"));

    const pushStatusOnDisk = JSON.parse(
      fs.readFileSync(path.join(hookDataDir, "push-status.json"), "utf8"),
    );
    assert.equal(pushStatusOnDisk.ok, true);
    assert.equal(pushStatusOnDisk.event, "task_completed");

    // 2c. Stop with fullyIdle: false does NOT push and sets waitingBackground=true
    await invokePushHook({
      hookEventName: "PreInvocation",
      conversationId: "conv-bg",
      invocationNum: 1,
      cwd: projectDir,
      lastUserInput: "background task",
    });
    await invokePushHook({
      hookEventName: "Stop",
      conversationId: "conv-bg",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: false,
      continuationActive: false,
    });
    await sleep(300);
    assert.equal(received.length, 1, "fullyIdle=false must not push");
    const stBg = JSON.parse(fs.readFileSync(pushStatePath, "utf8"));
    assert.equal(stBg["conv-bg"]?.waitingBackground, true);

    // 2d. USER_CANCELED does NOT push
    stBg["conv-cancel"] = {
      startedAt: Date.now() - 30_000,
      waitingBackground: false,
      cwd: projectDir,
      updatedAt: Date.now(),
    };
    fs.writeFileSync(pushStatePath, JSON.stringify(stBg), "utf8");
    await invokePushHook({
      hookEventName: "Stop",
      conversationId: "conv-cancel",
      terminationReason: "USER_CANCELED",
      fullyIdle: true,
      continuationActive: false,
    });
    await sleep(300);
    assert.equal(received.length, 1, "USER_CANCELED must not push");

    // 2e. ERROR termination pushes immediately even with short duration
    await invokePushHook({
      hookEventName: "PreInvocation",
      conversationId: "conv-err",
      invocationNum: 1,
      cwd: projectDir,
      lastUserInput: "failing build",
    });
    await invokePushHook({
      hookEventName: "Stop",
      conversationId: "conv-err",
      terminationReason: "ERROR",
      error: "tsc failed with exit code 2",
      fullyIdle: true,
      continuationActive: false,
      cwd: projectDir,
    });
    assert.ok(await waitForCount(2), "ERROR termination must push");
    assert.ok(received[1].body.title.includes("出错"));
    assert.ok(received[1].body.body.includes("tsc failed with exit code 2"));

    // 2f. PreToolUse(ask_question) returns decision=allow and pushes + cooldown dedupes repeat
    const askOut = await invokePushHook({
      hookEventName: "PreToolUse",
      conversationId: "conv-ask",
      cwd: projectDir,
      toolCall: {
        id: "ask_1",
        name: "ask_question",
        args: {
          questions: [{ question: "你希望使用哪种推送方式？" }],
        },
      },
    });
    assert.equal(askOut.decision, "allow", "PreToolUse must return decision=allow");
    assert.ok(await waitForCount(3), "ask_question PreToolUse must trigger push");
    assert.ok(received[2].body.title.includes("等你做决定"));
    assert.ok(received[2].body.body.includes("你希望使用哪种推送方式"));

    // Cooldown suppresses immediate second ask_question on same conversation
    const askOut2 = await invokePushHook({
      hookEventName: "PreToolUse",
      conversationId: "conv-ask",
      cwd: projectDir,
      toolCall: {
        id: "ask_2",
        name: "ask_question",
        args: { questions: [{ question: "重复问题" }] },
      },
    });
    assert.equal(askOut2.decision, "allow");
    await sleep(300);
    assert.equal(received.length, 3, "Cooldown must suppress rapid duplicate push");

    // 2g. ORCHESTRATOR_WORKER=1 suppresses push on both PreToolUse and Stop
    const workerAsk = await invokePushHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-worker",
        cwd: projectDir,
        toolCall: {
          id: "ask_w",
          name: "ask_question",
          args: { questions: [{ question: "worker ask" }] },
        },
      },
      { ORCHESTRATOR_WORKER: "1" },
    );
    assert.equal(workerAsk.decision, "allow");
    await invokePushHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-worker",
        terminationReason: "ERROR",
        error: "worker error",
        fullyIdle: true,
        continuationActive: false,
      },
      { ORCHESTRATOR_WORKER: "1" },
    );
    await sleep(300);
    assert.equal(received.length, 3, "ORCHESTRATOR_WORKER=1 must suppress pushes");

    // 2h. Wakeup guard continuation Stop does NOT push even with minDurationSec: 0
    fs.writeFileSync(
      path.join(hookDataDir, "push-notify.json"),
      JSON.stringify({
        enabled: true,
        channel: "bark",
        barkTarget: `${baseUrl}/hookBarkKey`,
        minDurationSec: 0,
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(hookDataDir, "watches", "latest-dispatch.json"),
      JSON.stringify({
        watchId: "batch_guard_push",
        notifId: "batch:batch_guard_push",
        kind: "batch",
        batchId: "batch_guard_push",
        taskIds: ["t1"],
        title: "Guard Push",
        createdAt: Date.now(),
      }),
      "utf8",
    );
    await invokePushHook({
      hookEventName: "PostToolUse",
      conversationId: "conv-guard",
      toolCall: {
        id: "t_disp",
        name: "call_mcp_tool",
        args: { ServerName: "ai-orchestrator_hub", ToolName: "dispatch_workers" },
      },
    });
    const guardStop = await invokePushHook({
      hookEventName: "Stop",
      conversationId: "conv-guard",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
      cwd: projectDir,
    });
    assert.equal(guardStop.decision, "continue");
    await sleep(300);
    assert.equal(received.length, 3, "Wakeup guard continuation Stop must not push");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try {
      fs.rmSync(pushTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { }
  }
}
