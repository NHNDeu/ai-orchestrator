import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { headTailTruncate } from "./frame.js";
import type { UuExecMode, UuJobRecord, UuJobStatus, UuShell } from "./types.js";

const MAX_JOBS_STORED = 60;
const JOB_PREVIEW_MAX_CHARS = 4096;
const JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function isTerminalJobStatus(status: UuJobStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "rejected" ||
    status === "expired" ||
    status === "timeout"
  );
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export interface CreateJobInput {
  deviceId: string;
  deviceName: string;
  session: string;
  shell: UuShell;
  mode: UuExecMode;
  command: string;
  cwd?: string;
  status: UuJobStatus;
  pendingId?: string;
  dangerous?: boolean;
}

export interface ReadJobOutputResult {
  found: boolean;
  text: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  eof: boolean;
}

export class UuJobStore {
  private readonly jobsDir: string;
  private readonly indexPath: string;
  private readonly watchesDir: string;
  private jobs: UuJobRecord[] = [];
  private waiters = new Map<string, Set<() => void>>();
  private aborters = new Map<string, () => void>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dataDir: string) {
    this.jobsDir = path.join(dataDir, "uu-jobs");
    this.indexPath = path.join(this.jobsDir, "index.json");
    this.watchesDir = path.join(dataDir, "watches");
    this.load();
  }

  private jobLogPath(jobId: string): string {
    return path.join(this.jobsDir, `${jobId}.log`);
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.indexPath)) return;
      const raw = JSON.parse(
        fs.readFileSync(this.indexPath, "utf8"),
      ) as UuJobRecord[];
      if (!Array.isArray(raw)) return;
      const now = Date.now();
      let dirty = false;
      const loaded: UuJobRecord[] = [];
      for (const item of raw) {
        if (!item || typeof item.id !== "string") continue;
        if (now - (item.createdAt || 0) > JOB_RETENTION_MS) {
          this.deleteLogFile(item.id);
          dirty = true;
          continue;
        }
        if (item.status === "running" || item.status === "queued") {
          item.status = "failed";
          item.finishedAt = now;
          item.error = item.error || "MCP 服务已重启，作业中断";
          dirty = true;
        }
        loaded.push(item);
      }
      this.jobs = loaded.slice(0, MAX_JOBS_STORED);
      if (dirty) {
        this.saveNow();
      }
    } catch {
      this.jobs = [];
    }
  }

  private deleteLogFile(jobId: string): void {
    try {
      const p = this.jobLogPath(jobId);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch { }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 150);
    this.saveTimer.unref?.();
  }

  private saveNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      writeJsonAtomic(this.indexPath, this.jobs);
    } catch { }
  }

  createJob(input: CreateJobInput): UuJobRecord {
    const id = `uuj_${crypto.randomBytes(4).toString("hex")}`;
    const record: UuJobRecord = {
      id,
      deviceId: input.deviceId,
      deviceName: input.deviceName,
      session: input.session,
      shell: input.shell,
      mode: input.mode,
      command: input.command,
      cwd: input.cwd,
      status: input.status,
      createdAt: Date.now(),
      exitCode: null,
      outputBytes: 0,
      outputPreview: "",
      pendingId: input.pendingId,
      dangerous: input.dangerous,
      watchId: `uu_${id}`,
    };
    this.jobs.unshift(record);
    if (this.jobs.length > MAX_JOBS_STORED) {
      const removed = this.jobs.splice(MAX_JOBS_STORED);
      for (const old of removed) {
        this.deleteLogFile(old.id);
      }
    }
    this.saveNow();
    return { ...record };
  }

  getJob(jobId: string): UuJobRecord | undefined {
    const found = this.jobs.find((j) => j.id === jobId);
    return found ? { ...found } : undefined;
  }

  getRecentJobs(deviceId?: string, limit = 40): UuJobRecord[] {
    const list = deviceId
      ? this.jobs.filter((j) => j.deviceId === deviceId)
      : this.jobs;
    return list.slice(0, limit).map((j) => ({ ...j }));
  }

  updateJob(jobId: string, patch: Partial<UuJobRecord>): UuJobRecord | undefined {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return undefined;
    Object.assign(job, patch);
    this.scheduleSave();
    return { ...job };
  }

  appendOutput(jobId: string, chunk: string): void {
    if (!chunk) return;
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return;
    const bytes = Buffer.byteLength(chunk, "utf8");
    job.outputBytes += bytes;
    const combined = job.outputPreview + chunk;
    job.outputPreview =
      combined.length > JOB_PREVIEW_MAX_CHARS
        ? combined.slice(-JOB_PREVIEW_MAX_CHARS)
        : combined;
    try {
      fs.mkdirSync(this.jobsDir, { recursive: true });
      fs.appendFileSync(this.jobLogPath(jobId), chunk, "utf8");
    } catch { }
    this.scheduleSave();
  }

  readOutput(jobId: string, offset = 0, maxBytes = 16384): ReadJobOutputResult {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) {
      return {
        found: false,
        text: "",
        offset: 0,
        nextOffset: 0,
        totalBytes: 0,
        eof: true,
      };
    }
    const logPath = this.jobLogPath(jobId);
    if (!fs.existsSync(logPath)) {
      const buf = Buffer.from(job.outputPreview || "", "utf8");
      const safeStart = Math.max(0, Math.min(offset, buf.length));
      const limit = Math.max(256, Math.min(262144, maxBytes));
      let end = Math.min(buf.length, safeStart + limit);
      while (end > safeStart && end < buf.length && (buf[end] & 0xc0) === 0x80) {
        end--;
      }
      return {
        found: true,
        text: buf.subarray(safeStart, end).toString("utf8"),
        offset: safeStart,
        nextOffset: end,
        totalBytes: buf.length,
        eof: end >= buf.length,
      };
    }

    try {
      const stat = fs.statSync(logPath);
      const totalBytes = stat.size;
      const safeStart = Math.max(0, Math.min(offset, totalBytes));
      const limit = Math.max(256, Math.min(262144, maxBytes));
      if (safeStart >= totalBytes) {
        return {
          found: true,
          text: "",
          offset: safeStart,
          nextOffset: totalBytes,
          totalBytes,
          eof: true,
        };
      }
      const toRead = Math.min(limit, totalBytes - safeStart);
      const fd = fs.openSync(logPath, "r");
      const buf = Buffer.alloc(toRead);
      try {
        fs.readSync(fd, buf, 0, toRead, safeStart);
      } finally {
        fs.closeSync(fd);
      }

      // Align start/end to UTF-8 codepoint boundaries
      let startRel = 0;
      while (startRel < buf.length && (buf[startRel] & 0xc0) === 0x80) {
        startRel++;
      }
      let endRel = buf.length;
      if (safeStart + endRel < totalBytes) {
        while (endRel > startRel && (buf[endRel - 1] & 0xc0) === 0x80) {
          endRel--;
        }
        // If the byte at endRel-1 starts a multi-byte char that was cut off, drop it too
        if (endRel > startRel) {
          const b = buf[endRel - 1];
          const needed =
            (b & 0xe0) === 0xc0
              ? 2
              : (b & 0xf0) === 0xe0
                ? 3
                : (b & 0xf8) === 0xf0
                  ? 4
                  : 1;
          if (needed > 1) {
            endRel--;
          }
        }
      }
      const slice = buf.subarray(startRel, endRel);
      const nextOffset = safeStart + endRel;
      return {
        found: true,
        text: slice.toString("utf8"),
        offset: safeStart + startRel,
        nextOffset,
        totalBytes,
        eof: nextOffset >= totalBytes,
      };
    } catch {
      return {
        found: true,
        text: job.outputPreview || "",
        offset: 0,
        nextOffset: Buffer.byteLength(job.outputPreview || "", "utf8"),
        totalBytes: job.outputBytes,
        eof: true,
      };
    }
  }

  getFormattedOutput(
    jobId: string,
    maxBytes = 8192,
  ): { text: string; truncated: boolean; totalBytes: number } {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { text: "", truncated: false, totalBytes: 0 };
    const logPath = this.jobLogPath(jobId);
    if (!fs.existsSync(logPath)) {
      const res = headTailTruncate(job.outputPreview || "", maxBytes);
      return {
        text: res.text,
        truncated: res.truncated,
        totalBytes: Buffer.byteLength(job.outputPreview || "", "utf8"),
      };
    }
    try {
      const stat = fs.statSync(logPath);
      const totalBytes = stat.size;
      const limit = Math.max(512, maxBytes);
      if (totalBytes <= limit) {
        const full = fs.readFileSync(logPath, "utf8");
        return { text: full, truncated: false, totalBytes };
      }
      // Read head and tail directly from file so multi-megabyte logs stay O(maxBytes)
      const headBudget = Math.max(256, Math.min(2048, Math.floor(limit * 0.25)));
      const tailBudget = Math.max(256, limit - headBudget);
      const headRes = this.readOutput(jobId, 0, headBudget);
      const tailStart = Math.max(headRes.nextOffset, totalBytes - tailBudget);
      const tailRes = this.readOutput(jobId, tailStart, tailBudget + 16);
      const omitted = Math.max(0, tailRes.offset - headRes.nextOffset);
      return {
        text: `${headRes.text}\n... [省略 ${omitted} 字节，可用 uu_job read 查看完整日志] ...\n${tailRes.text}`,
        truncated: true,
        totalBytes,
      };
    } catch {
      const res = headTailTruncate(job.outputPreview || "", maxBytes);
      return { text: res.text, truncated: res.truncated, totalBytes: job.outputBytes };
    }
  }

  registerAbort(jobId: string, abortFn: () => void): void {
    this.aborters.set(jobId, abortFn);
  }

  clearAbort(jobId: string): void {
    this.aborters.delete(jobId);
  }

  triggerAbort(jobId: string): boolean {
    const fn = this.aborters.get(jobId);
    if (!fn) return false;
    fn();
    return true;
  }

  waitForJob(jobId: string, waitMs: number): Promise<UuJobRecord | undefined> {
    const current = this.jobs.find((j) => j.id === jobId);
    if (!current || isTerminalJobStatus(current.status) || waitMs <= 0) {
      return Promise.resolve(current ? { ...current } : undefined);
    }

    return new Promise<UuJobRecord | undefined>((resolve) => {
      let settled = false;
      const onDone = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.get(jobId)?.delete(onDone);
        resolve(this.getJob(jobId));
      };

      let set = this.waiters.get(jobId);
      if (!set) {
        set = new Set();
        this.waiters.set(jobId, set);
      }
      set.add(onDone);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.waiters.get(jobId)?.delete(onDone);
        resolve(this.getJob(jobId));
      }, waitMs);
      timer.unref?.();
    });
  }

  markTerminal(
    jobId: string,
    patch: Partial<UuJobRecord> & { status: UuJobStatus },
  ): UuJobRecord | undefined {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return undefined;
    Object.assign(job, patch, {
      finishedAt: patch.finishedAt ?? Date.now(),
    });
    this.aborters.delete(jobId);
    this.saveNow();

    // Write native watcher done file (METADATA ONLY — never embed untrusted remote stdout)
    this.writeWatchDoneFile(job);

    const set = this.waiters.get(jobId);
    if (set) {
      this.waiters.delete(jobId);
      for (const cb of set) {
        try {
          cb();
        } catch { }
      }
    }
    return { ...job };
  }

  private writeWatchDoneFile(job: UuJobRecord): void {
    try {
      const durMs = Math.max(
        0,
        (job.finishedAt ?? Date.now()) - (job.startedAt ?? job.createdAt),
      );
      const durSec = (durMs / 1000).toFixed(1);
      const exitPart =
        typeof job.exitCode === "number" ? ` · exit=${job.exitCode}` : "";
      const cwdPart = job.resultCwd ? ` · cwd=${job.resultCwd}` : "";
      const summaryText = `[UU Remote] 作业 ${job.id} (${job.deviceName} · ${job.session}) 已结束：状态=${job.status}${exitPart} · 用时 ${durSec}s${cwdPart}\n请调用 \`uu_job\`（op: "read", jobId: "${job.id}"）获取远端输出并向用户简洁汇报。`;
      const donePath = path.join(this.watchesDir, `${job.watchId}.done.json`);
      writeJsonAtomic(donePath, {
        watchId: job.watchId,
        kind: "uu_job",
        jobId: job.id,
        deviceId: job.deviceId,
        status: job.status,
        exitCode: job.exitCode,
        completedAt: job.finishedAt ?? Date.now(),
        summaryText,
      });
    } catch {
      // Best effort
    }
  }
}
