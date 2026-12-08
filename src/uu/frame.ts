export type FrameParserState = "WAIT_BEGIN" | "STREAM" | "DONE";

export interface FrameResult {
  exitCode: number | null;
  cwd?: string;
}

/**
 * Event-driven streaming frame parser for UU remote terminal output.
 *
 * Protocol:
 *   __UU_BEGIN_<reqId>__
 *   <command output...>
 *   __UU_END_<reqId>_<exitCode>__
 *   or
 *   __UU_END_<reqId>_<exitCode>_<base64Utf8Cwd>__
 *
 * Uses bounded rolling tail buffers so arbitrarily large output (>256KB, >10MB)
 * never evicts the BEGIN marker or breaks split markers across PTY chunks.
 */
export class StreamingFrameParser {
  private state: FrameParserState = "WAIT_BEGIN";
  private readonly beginMarker: string;
  private readonly endPrefix: string;
  private readonly endRe: RegExp;
  private readonly beginGuardLen: number;
  private readonly endGuardLen: number;
  private carry = "";
  private exitCode: number | null = null;
  private cwd?: string;
  private readonly onOutputChunk: (text: string) => void;

  constructor(reqId: string, onOutputChunk: (text: string) => void) {
    this.beginMarker = `__UU_BEGIN_${reqId}__`;
    this.endPrefix = `__UU_END_${reqId}_`;
    this.endRe = new RegExp(
      `__UU_END_${reqId}_(-?\\d+)(?:_([A-Za-z0-9+/=]*))?__`,
    );
    this.beginGuardLen = Math.max(this.beginMarker.length * 2, 256);
    // Enough to hold __UU_END_<reqId>_<exitCode>_<base64Cwd>__ even across chunks
    this.endGuardLen = this.endPrefix.length + 512;
    this.onOutputChunk = onOutputChunk;
  }

  getState(): FrameParserState {
    return this.state;
  }

  isDone(): boolean {
    return this.state === "DONE";
  }

  getResult(): FrameResult {
    return {
      exitCode: this.exitCode,
      cwd: this.cwd,
    };
  }

  feed(cleanedChunk: string): boolean {
    if (this.state === "DONE" || !cleanedChunk) {
      return this.state === "DONE";
    }

    if (this.state === "WAIT_BEGIN") {
      this.carry += cleanedChunk;
      const idx = this.carry.indexOf(this.beginMarker);
      if (idx === -1) {
        if (this.carry.length > this.beginGuardLen) {
          this.carry = this.carry.slice(-this.beginGuardLen);
        }
        return false;
      }

      let afterIdx = idx + this.beginMarker.length;
      if (this.carry[afterIdx] === "\n") {
        afterIdx += 1;
      }
      const remainder = this.carry.slice(afterIdx);
      this.carry = "";
      this.state = "STREAM";
      if (remainder) {
        return this.processStream(remainder);
      }
      return false;
    }

    return this.processStream(cleanedChunk);
  }

  private processStream(chunk: string): boolean {
    this.carry += chunk;
    const match = this.endRe.exec(this.carry);
    if (match) {
      const before = this.carry.slice(0, match.index).replace(/\n$/, "");
      if (before) {
        this.onOutputChunk(before);
      }
      const parsedCode = Number.parseInt(match[1], 10);
      this.exitCode = Number.isFinite(parsedCode) ? parsedCode : null;
      if (match[2]) {
        try {
          const decoded = Buffer.from(match[2], "base64").toString("utf8").trim();
          if (decoded) {
            this.cwd = decoded;
          }
        } catch {
          // Ignore malformed cwd payload
        }
      }
      this.carry = "";
      this.state = "DONE";
      return true;
    }

    if (this.carry.length > this.endGuardLen) {
      const flushLen = this.carry.length - this.endGuardLen;
      const toFlush = this.carry.slice(0, flushLen);
      this.carry = this.carry.slice(flushLen);
      if (toFlush) {
        this.onOutputChunk(toFlush);
      }
    }
    return false;
  }

  /**
   * Flush any buffered stream tail (used when a command is cancelled/timed out
   * before END arrives so the caller still sees partial output).
   */
  flushPartial(): void {
    if (this.state === "STREAM" && this.carry) {
      const rem = this.carry;
      this.carry = "";
      this.onOutputChunk(rem);
    }
  }
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  let end = Math.min(buf.length, Math.max(0, maxBytes));
  while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  let start = Math.max(0, buf.length - Math.max(0, maxBytes));
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Truncate large UTF-8 text by preserving ~25% head and ~75% tail on valid
 * UTF-8 codepoint boundaries, inserting a clear omission notice in the middle.
 */
export function headTailTruncate(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const limit = Math.max(512, maxBytes);
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) {
    return { text, truncated: false };
  }
  const headBudget = Math.max(256, Math.min(2048, Math.floor(limit * 0.25)));
  const tailBudget = Math.max(256, limit - headBudget);
  const head = sliceUtf8Head(buf, headBudget);
  const tail = sliceUtf8Tail(buf, tailBudget);
  const omitted = Math.max(
    0,
    buf.length - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"),
  );
  return {
    text: `${head}\n... [省略 ${omitted} 字节，可用 uu_job read 查看完整日志] ...\n${tail}`,
    truncated: true,
  };
}
