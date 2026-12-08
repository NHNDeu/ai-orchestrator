import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const targetDir = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  "ai-orchestrator",
);

function syncDirInPlace(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      syncDirInPlace(srcPath, dstPath);
    } else {
      try {
        fs.copyFileSync(srcPath, dstPath);
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : "";
        if ((code === "EPERM" || code === "EBUSY") && /\.exe$/i.test(entry.name)) {
          console.warn(
            `[ai-orchestrator] Warning: skipped locked binary ${dstPath} (${code}); restart MCP server to replace it.`,
          );
          continue;
        }
        throw err;
      }
    }
  }
}

console.log("[ai-orchestrator] Building production bundles...");
execSync("npm run build", { cwd: repoRoot, stdio: "inherit" });

fs.mkdirSync(targetDir, { recursive: true });

for (const file of ["plugin.json", "mcp_config.json", "hooks.json"]) {
  fs.copyFileSync(path.join(repoRoot, file), path.join(targetDir, file));
}

for (const dir of ["assets", "rules", "skills", "dist"]) {
  const src = path.join(repoRoot, dir);
  const dst = path.join(targetDir, dir);
  syncDirInPlace(src, dst);
}

console.log(`\nInstalled ai-orchestrator plugin to:\n  ${targetDir}`);
console.log("\nNext steps:");
console.log("  1. Restart or refresh MCP Servers in Google Antigravity.");
console.log(
  '  2. Open "AI Orchestrator" from the Left Sidebar or Side Pane "+" menu.',
);
