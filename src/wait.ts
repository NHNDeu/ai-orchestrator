import fs from "node:fs";
import path from "node:path";

interface DoneTaskSummary {
  id: string;
  name: string;
  engine: string;
  model: string;
  status: string;
  durationSec?: number;
  costUsd?: number;
  changedFiles?: string[];
  error?: string;
}

interface WatchDoneFile {
  watchId?: string;
  notifId?: string;
  kind?: "batch" | "resume" | "uu_job";
  batchId?: string;
  jobId?: string;
  taskIds?: string[];
  title?: string;
  completedAt?: number;
  summaryText?: string;
  tasks?: DoneTaskSummary[];
}

interface RunsJsonTask {
  id: string;
  batchId?: string;
  name?: string;
  engine?: string;
  status?: string;
  finishedAt?: number;
}

function sanitizeWatchId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function parseArgs(argv: string[]): {
  dataDir: string;
  watchId: string;
  timeoutSec: number;
} {
  let dataDir = "";
  let watchId = "";
  let timeoutSec = 1860;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && i + 1 < argv.length) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if ((arg === "--watch" || arg === "--batch") && i + 1 < argv.length) {
      watchId = argv[++i];
    } else if (arg.startsWith("--watch=")) {
      watchId = arg.slice("--watch=".length);
    } else if (arg.startsWith("--batch=")) {
      watchId = arg.slice("--batch=".length);
    } else if (arg === "--timeout" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed)) timeoutSec = parsed;
    } else if (arg.startsWith("--timeout=")) {
      const parsed = Number(arg.slice("--timeout=".length));
      if (Number.isFinite(parsed)) timeoutSec = parsed;
    }
  }

  const clampedTimeout = Math.min(7200, Math.max(5, Math.round(timeoutSec)));
  return {
    dataDir: dataDir.trim(),
    watchId: watchId.trim(),
    timeoutSec: clampedTimeout,
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  try {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // Best effort
  }
}

function formatFallbackDone(data: WatchDoneFile, safeId: string): string {
  if (typeof data.summaryText === "string" && data.summaryText.trim()) {
    return data.summaryText.trim();
  }
  if (data.kind === "uu_job" || safeId.startsWith("uu_")) {
    const jobId = data.jobId || safeId.replace(/^uu_/, "");
    return `[UU Remote] 作业 ${jobId} 已结束，请调用 \`uu_job\`（op: "read", jobId: "${jobId}"）查看结果。`;
  }
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const okCount = tasks.filter((t) => t.status === "completed").length;
  const target = data.batchId
    ? `batchId: "${data.batchId}"`
    : `taskIds: ${JSON.stringify(data.taskIds ?? [])}`;
  return `[AI Orchestrator] 批次「${data.title || safeId}」已结束（完成 ${okCount}/${tasks.length}）\n请调用 \`workers_status\`（${target}, waitSec: 0）获取完整结果并向用户简洁汇报。`;
}

function main(): void {
  const { dataDir, watchId, timeoutSec } = parseArgs(process.argv.slice(2));
  if (!dataDir || !watchId) {
    process.stderr.write(
      "Usage: node wait.cjs --data-dir <dir> --watch <watchId> [--timeout <sec>]\n",
    );
    process.exit(2);
  }

  const safeId = sanitizeWatchId(watchId);
  const watchesDir = path.join(dataDir, "watches");
  const donePath = path.join(watchesDir, `${safeId}.done.json`);
  const watchingPath = path.join(watchesDir, `${safeId}.watching`);
  const deliveredPath = path.join(watchesDir, `${safeId}.delivered`);
  const runsPath = path.join(dataDir, "runs.json");

  fs.mkdirSync(watchesDir, { recursive: true });
  writeJsonAtomic(watchingPath, {
    pid: process.pid,
    watchId: safeId,
    startedAt: Date.now(),
  });

  const cleanupWatching = (): void => {
    try {
      if (fs.existsSync(watchingPath)) {
        fs.unlinkSync(watchingPath);
      }
    } catch {
      // Best effort
    }
  };

  let finished = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let timeoutTimer: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;

  const finish = (message: string, markDelivered: boolean): void => {
    if (finished) return;
    finished = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore
      }
      watcher = null;
    }
    if (markDelivered) {
      writeJsonAtomic(deliveredPath, {
        watchId: safeId,
        deliveredAt: Date.now(),
        via: "watcher",
        pid: process.pid,
      });
    }
    cleanupWatching();
    process.stdout.write(`${message}\n`);
    process.exit(0);
  };

  const tryCheckCompletion = (): string | null => {
    if (fs.existsSync(donePath)) {
      try {
        const raw = JSON.parse(
          fs.readFileSync(donePath, "utf8"),
        ) as WatchDoneFile;
        return formatFallbackDone(raw, safeId);
      } catch {
        return null;
      }
    }

    if (fs.existsSync(deliveredPath)) {
      return `[AI Orchestrator] 监听批次 ${safeId} 已完成并被读取，监听自动结束。`;
    }

    if (fs.existsSync(runsPath)) {
      try {
        const runs = JSON.parse(fs.readFileSync(runsPath, "utf8")) as {
          tasks?: RunsJsonTask[];
        };
        const tasks = (runs.tasks ?? []).filter((t) => t.batchId === safeId);
        if (
          tasks.length > 0 &&
          tasks.every(
            (t) => t.status === "completed" || t.status === "cancelled",
          )
        ) {
          const maxFinishedAt = Math.max(
            ...tasks.map((t) => (typeof t.finishedAt === "number" ? t.finishedAt : 0)),
          );
          if (maxFinishedAt > 0 && Date.now() - maxFinishedAt > 15_000) {
            const okCount = tasks.filter((t) => t.status === "completed").length;
            return `[AI Orchestrator] 批次 ${safeId} 已结束（完成 ${okCount}/${tasks.length}）\n请调用 \`workers_status\`（batchId: "${safeId}", waitSec: 0）获取完整结果并向用户简洁汇报。`;
          }
        }
      } catch {
        // Ignore transient parse error
      }
    }

    return null;
  };

  const check = (): void => {
    if (finished) return;
    const msg = tryCheckCompletion();
    if (msg !== null) {
      finish(msg, true);
    }
  };

  process.on("SIGINT", () => {
    cleanupWatching();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanupWatching();
    process.exit(143);
  });
  process.on("exit", cleanupWatching);

  // Immediate check in case the batch already finished before wait.cjs started.
  check();

  try {
    watcher = fs.watch(watchesDir, () => {
      check();
    });
    watcher.on("error", () => {
      // Fallback interval continues to poll
    });
  } catch {
    // Fallback interval handles environments without fs.watch
  }

  pollTimer = setInterval(check, 1500);
  timeoutTimer = setTimeout(() => {
    const timeoutMsg = safeId.startsWith("uu_")
      ? `[UU Remote] 等待监听超时（${timeoutSec}s，watchId: ${safeId}），请调用 uu_job 检查当前状态。`
      : `[AI Orchestrator] 等待监听超时（${timeoutSec}s，watchId: ${safeId}），请调用 workers_status 检查当前状态。`;
    finish(timeoutMsg, false);
  }, timeoutSec * 1000);
}

main();
