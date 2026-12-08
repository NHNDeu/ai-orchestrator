import type { UuFileWriteMode, UuShell } from "./types.js";

export const MAX_TRANSFER_BYTES = 10 * 1024 * 1024; // 10 MB
export const PUSH_CHUNK_BYTES = 48 * 1024; // 48 KB raw -> ~64 KB base64
export const PULL_CHUNK_BYTES = 64 * 1024; // 64 KB raw
export const DEFAULT_READ_BYTES = 65536;
export const MAX_READ_BYTES = 262144;

const FJSON_START = "__UU_FJSON_START__";
const FJSON_END = "__UU_FJSON_END__";

function escPs(s: string): string {
  return s.replace(/'/g, "''");
}

function escSh(s: string): string {
  return s.replace(/'/g, "'\\''");
}

function isWindowsShell(shell: UuShell): boolean {
  return shell === "powershell" || shell === "cmd";
}

export interface RemoteStatData {
  exists: boolean;
  isDirectory?: boolean;
  size?: number;
  mtimeMs?: number;
  sha256?: string;
}

export interface RemoteListData {
  exists: boolean;
  isDirectory?: boolean;
  entries?: Array<{
    name: string;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
  }>;
  truncated?: boolean;
}

export interface RemoteReadChunkData {
  exists: boolean;
  isDirectory?: boolean;
  totalBytes?: number;
  offset?: number;
  length?: number;
  b64?: string;
  sha256?: string;
  error?: string;
}

export interface RemoteWriteChunkData {
  ok: boolean;
  written?: number;
  error?: string;
}

export interface RemoteFinalizeWriteData {
  ok: boolean;
  size?: number;
  sha256?: string;
  error?: string;
}

export function extractFileJson<T>(output: string): T | null {
  const startIdx = output.lastIndexOf(FJSON_START);
  if (startIdx === -1) return null;
  const afterStart = startIdx + FJSON_START.length;
  const endIdx = output.indexOf(FJSON_END, afterStart);
  if (endIdx === -1) return null;
  const raw = output.slice(afterStart, endIdx).trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function metaComment(op: string, payload: Record<string, unknown>): string {
  return `# UU_FILE_META:${op}:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64")}`;
}

export function buildStatScript(shell: UuShell, remotePath: string): string {
  const header = metaComment("stat", { path: remotePath });
  if (isWindowsShell(shell)) {
    const p = escPs(remotePath);
    return [
      header,
      `$p = '${p}'`,
      `$res = @{ exists = $false }`,
      `if (Test-Path -LiteralPath $p) {`,
      `  $it = Get-Item -LiteralPath $p -Force`,
      `  $isDir = [bool]$it.PSIsContainer`,
      `  $sz = if ($isDir) { 0 } else { [int64]$it.Length }`,
      `  $mt = [int64]([DateTimeOffset]$it.LastWriteTimeUtc).ToUnixTimeMilliseconds()`,
      `  $res = @{ exists = $true; isDirectory = $isDir; size = $sz; mtimeMs = $mt }`,
      `  if (-not $isDir -and $sz -le ${MAX_TRANSFER_BYTES}) {`,
      `    $fs = [IO.File]::OpenRead($it.FullName)`,
      `    try { $sha = [Security.Cryptography.SHA256]::Create(); $res.sha256 = ([BitConverter]::ToString($sha.ComputeHash($fs)) -replace '-','').ToLowerInvariant() } finally { $fs.Close() }`,
      `  }`,
      `}`,
      `$j = $res | ConvertTo-Json -Compress`,
      `Write-Output ('__UU_FJSON_' + 'START__' + $j + '__UU_FJSON_' + 'END__')`,
    ].join("\n");
  }

  const p = escSh(remotePath);
  return [
    header,
    `python3 - '${p}' <<'PY'`,
    `import hashlib, json, os, sys`,
    `p = sys.argv[1]`,
    `if not os.path.exists(p):`,
    `  res = {"exists": False}`,
    `else:`,
    `  st = os.stat(p)`,
    `  is_dir = os.path.isdir(p)`,
    `  res = {"exists": True, "isDirectory": is_dir, "size": 0 if is_dir else st.st_size, "mtimeMs": int(st.st_mtime * 1000)}`,
    `  if not is_dir and st.st_size <= ${MAX_TRANSFER_BYTES}:`,
    `    h = hashlib.sha256()`,
    `    with open(p, "rb") as f:`,
    `      for chunk in iter(lambda: f.read(65536), b""):`,
    `        h.update(chunk)`,
    `    res["sha256"] = h.hexdigest()`,
    `print("__UU_FJSON_" + "START__" + json.dumps(res, ensure_ascii=False) + "__UU_FJSON_" + "END__")`,
    `PY`,
  ].join("\n");
}

export function buildListScript(shell: UuShell, remotePath: string): string {
  const header = metaComment("list", { path: remotePath });
  if (isWindowsShell(shell)) {
    const p = escPs(remotePath);
    return [
      header,
      `$p = '${p}'`,
      `$res = @{ exists = $false; entries = @(); truncated = $false }`,
      `if (Test-Path -LiteralPath $p) {`,
      `  $it = Get-Item -LiteralPath $p -Force`,
      `  $isDir = [bool]$it.PSIsContainer`,
      `  $entries = @()`,
      `  $trunc = $false`,
      `  if ($isDir) {`,
      `    $all = @(Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue)`,
      `    if ($all.Count -gt 200) { $trunc = $true; $all = $all[0..199] }`,
      `    foreach ($c in $all) {`,
      `      $entries += @{ name = $c.Name; isDirectory = [bool]$c.PSIsContainer; size = if ($c.PSIsContainer) { 0 } else { [int64]$c.Length }; mtimeMs = [int64]([DateTimeOffset]$c.LastWriteTimeUtc).ToUnixTimeMilliseconds() }`,
      `    }`,
      `  }`,
      `  $res = @{ exists = $true; isDirectory = $isDir; entries = $entries; truncated = $trunc }`,
      `}`,
      `$j = $res | ConvertTo-Json -Compress -Depth 4`,
      `Write-Output ('__UU_FJSON_' + 'START__' + $j + '__UU_FJSON_' + 'END__')`,
    ].join("\n");
  }

  const p = escSh(remotePath);
  return [
    header,
    `python3 - '${p}' <<'PY'`,
    `import json, os, sys`,
    `p = sys.argv[1]`,
    `if not os.path.exists(p):`,
    `  res = {"exists": False, "entries": [], "truncated": False}`,
    `else:`,
    `  is_dir = os.path.isdir(p)`,
    `  entries = []`,
    `  trunc = False`,
    `  if is_dir:`,
    `    names = sorted(os.listdir(p))`,
    `    if len(names) > 200:`,
    `      trunc = True`,
    `      names = names[:200]`,
    `    for name in names:`,
    `      full = os.path.join(p, name)`,
    `      try:`,
    `        st = os.stat(full)`,
    `        d = os.path.isdir(full)`,
    `        entries.append({"name": name, "isDirectory": d, "size": 0 if d else st.st_size, "mtimeMs": int(st.st_mtime * 1000)})`,
    `      except Exception:`,
    `        pass`,
    `  res = {"exists": True, "isDirectory": is_dir, "entries": entries, "truncated": trunc}`,
    `print("__UU_FJSON_" + "START__" + json.dumps(res, ensure_ascii=False) + "__UU_FJSON_" + "END__")`,
    `PY`,
  ].join("\n");
}

export function buildReadChunkScript(
  shell: UuShell,
  remotePath: string,
  offset: number,
  length: number,
): string {
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLen = Math.max(256, Math.min(MAX_READ_BYTES, Math.floor(length)));
  const header = metaComment("read", {
    path: remotePath,
    offset: safeOffset,
    length: safeLen,
  });

  if (isWindowsShell(shell)) {
    const p = escPs(remotePath);
    return [
      header,
      `$p = '${p}'`,
      `$res = @{ exists = $false }`,
      `if (Test-Path -LiteralPath $p) {`,
      `  $it = Get-Item -LiteralPath $p -Force`,
      `  if ($it.PSIsContainer) {`,
      `    $res = @{ exists = $true; isDirectory = $true; error = 'Target is a directory' }`,
      `  } else {`,
      `    $fs = [IO.File]::OpenRead($it.FullName)`,
      `    try {`,
      `      $total = [int64]$fs.Length`,
      `      $off = [Math]::Min($total, [int64]${safeOffset})`,
      `      $rem = [int][Math]::Min([int64]${safeLen}, $total - $off)`,
      `      $buf = New-Object byte[] $rem`,
      `      $read = 0`,
      `      if ($rem -gt 0) { $fs.Position = $off; $read = $fs.Read($buf, 0, $rem) }`,
      `      if ($read -lt $rem) { $tmp = New-Object byte[] $read; [Array]::Copy($buf, $tmp, $read); $buf = $tmp }`,
      `      $sha = [Security.Cryptography.SHA256]::Create()`,
      `      $hash = ([BitConverter]::ToString($sha.ComputeHash($buf)) -replace '-','').ToLowerInvariant()`,
      `      $res = @{ exists = $true; isDirectory = $false; totalBytes = $total; offset = $off; length = $read; b64 = [Convert]::ToBase64String($buf); sha256 = $hash }`,
      `    } finally { $fs.Close() }`,
      `  }`,
      `}`,
      `$j = $res | ConvertTo-Json -Compress`,
      `Write-Output ('__UU_FJSON_' + 'START__' + $j + '__UU_FJSON_' + 'END__')`,
    ].join("\n");
  }

  const p = escSh(remotePath);
  return [
    header,
    `python3 - '${p}' ${safeOffset} ${safeLen} <<'PY'`,
    `import base64, hashlib, json, os, sys`,
    `p, off, ln = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])`,
    `if not os.path.exists(p):`,
    `  res = {"exists": False}`,
    `elif os.path.isdir(p):`,
    `  res = {"exists": True, "isDirectory": True, "error": "Target is a directory"}`,
    `else:`,
    `  total = os.path.getsize(p)`,
    `  off = min(total, max(0, off))`,
    `  with open(p, "rb") as f:`,
    `    f.seek(off)`,
    `    data = f.read(ln)`,
    `  res = {"exists": True, "isDirectory": False, "totalBytes": total, "offset": off, "length": len(data), "b64": base64.b64encode(data).decode("ascii"), "sha256": hashlib.sha256(data).hexdigest()}`,
    `print("__UU_FJSON_" + "START__" + json.dumps(res, ensure_ascii=False) + "__UU_FJSON_" + "END__")`,
    `PY`,
  ].join("\n");
}

export function buildWriteChunkScript(
  shell: UuShell,
  tempPath: string,
  b64Chunk: string,
  append: boolean,
): string {
  const header = metaComment("write_chunk", {
    tempPath,
    b64: b64Chunk,
    append,
  });

  if (isWindowsShell(shell)) {
    const tp = escPs(tempPath);
    return [
      header,
      `$tp = '${tp}'`,
      `$dir = Split-Path -Parent $tp`,
      `if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }`,
      `$bytes = [Convert]::FromBase64String('${b64Chunk}')`,
      `$mode = if ($${append ? "true" : "false"}) { [IO.FileMode]::Append } else { [IO.FileMode]::Create }`,
      `$fs = New-Object IO.FileStream($tp, $mode, [IO.FileAccess]::Write, [IO.FileShare]::None)`,
      `try { if ($bytes.Length -gt 0) { $fs.Write($bytes, 0, $bytes.Length) } } finally { $fs.Close() }`,
      `$j = (@{ ok = $true; written = $bytes.Length } | ConvertTo-Json -Compress)`,
      `Write-Output ('__UU_FJSON_' + 'START__' + $j + '__UU_FJSON_' + 'END__')`,
    ].join("\n");
  }

  const tp = escSh(tempPath);
  return [
    header,
    `python3 - '${tp}' '${append ? "1" : "0"}' '${b64Chunk}' <<'PY'`,
    `import base64, json, os, sys`,
    `tp, ap, b64 = sys.argv[1], sys.argv[2] == "1", sys.argv[3]`,
    `d = os.path.dirname(tp)`,
    `if d: os.makedirs(d, exist_ok=True)`,
    `data = base64.b64decode(b64)`,
    `with open(tp, "ab" if ap else "wb") as f:`,
    `  f.write(data)`,
    `print("__UU_FJSON_" + "START__" + json.dumps({"ok": True, "written": len(data)}) + "__UU_FJSON_" + "END__")`,
    `PY`,
  ].join("\n");
}

export function buildFinalizeWriteScript(
  shell: UuShell,
  tempPath: string,
  targetPath: string,
  mode: UuFileWriteMode,
  expectedSha256?: string,
): string {
  const header = metaComment("finalize_write", {
    tempPath,
    targetPath,
    mode,
    expectedSha256: expectedSha256 || "",
  });

  if (isWindowsShell(shell)) {
    const tp = escPs(tempPath);
    const dst = escPs(targetPath);
    const exp = escPs(expectedSha256 || "");
    return [
      header,
      `$tp = '${tp}'; $dst = '${dst}'; $mode = '${mode}'; $exp = '${exp}'`,
      `$res = @{ ok = $false; error = 'Unknown error' }`,
      `try {`,
      `  if (-not (Test-Path -LiteralPath $tp)) { throw 'Temp file missing' }`,
      `  $fs = [IO.File]::OpenRead($tp)`,
      `  try { $sha = [Security.Cryptography.SHA256]::Create(); $actual = ([BitConverter]::ToString($sha.ComputeHash($fs)) -replace '-','').ToLowerInvariant(); $sz = [int64]$fs.Length } finally { $fs.Close() }`,
      `  if ($exp -and $actual -ne $exp) { Remove-Item -LiteralPath $tp -Force -ErrorAction SilentlyContinue; throw ('SHA-256 mismatch: expected ' + $exp + ', got ' + $actual) }`,
      `  $dir = Split-Path -Parent $dst`,
      `  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }`,
      `  if ($mode -eq 'create' -and (Test-Path -LiteralPath $dst)) { Remove-Item -LiteralPath $tp -Force -ErrorAction SilentlyContinue; throw 'Target file already exists (mode=create)' }`,
      `  if ($mode -eq 'append' -and (Test-Path -LiteralPath $dst)) {`,
      `    $inS = [IO.File]::OpenRead($tp); $outS = New-Object IO.FileStream($dst, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::None)`,
      `    try { $inS.CopyTo($outS) } finally { $inS.Close(); $outS.Close() }`,
      `    Remove-Item -LiteralPath $tp -Force -ErrorAction SilentlyContinue`,
      `  } else {`,
      `    Move-Item -LiteralPath $tp -Destination $dst -Force`,
      `  }`,
      `  $res = @{ ok = $true; size = $sz; sha256 = $actual }`,
      `} catch { $res = @{ ok = $false; error = $_.Exception.Message } }`,
      `$j = $res | ConvertTo-Json -Compress`,
      `Write-Output ('__UU_FJSON_' + 'START__' + $j + '__UU_FJSON_' + 'END__')`,
    ].join("\n");
  }

  const tp = escSh(tempPath);
  const dst = escSh(targetPath);
  const exp = escSh(expectedSha256 || "");
  return [
    header,
    `python3 - '${tp}' '${dst}' '${mode}' '${exp}' <<'PY'`,
    `import hashlib, json, os, shutil, sys`,
    `tp, dst, mode, exp = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]`,
    `try:`,
    `  if not os.path.exists(tp): raise RuntimeError("Temp file missing")`,
    `  h = hashlib.sha256()`,
    `  sz = 0`,
    `  with open(tp, "rb") as f:`,
    `    for c in iter(lambda: f.read(65536), b""):`,
    `      h.update(c); sz += len(c)`,
    `  actual = h.hexdigest()`,
    `  if exp and actual != exp:`,
    `    os.remove(tp)`,
    `    raise RuntimeError(f"SHA-256 mismatch: expected {exp}, got {actual}")`,
    `  d = os.path.dirname(dst)`,
    `  if d: os.makedirs(d, exist_ok=True)`,
    `  if mode == "create" and os.path.exists(dst):`,
    `    os.remove(tp)`,
    `    raise RuntimeError("Target file already exists (mode=create)")`,
    `  if mode == "append" and os.path.exists(dst):`,
    `    with open(tp, "rb") as fin, open(dst, "ab") as fout:`,
    `      shutil.copyfileobj(fin, fout)`,
    `    os.remove(tp)`,
    `  else:`,
    `    os.replace(tp, dst)`,
    `  res = {"ok": True, "size": sz, "sha256": actual}`,
    `except Exception as e:`,
    `  res = {"ok": False, "error": str(e)}`,
    `print("__UU_FJSON_" + "START__" + json.dumps(res, ensure_ascii=False) + "__UU_FJSON_" + "END__")`,
    `PY`,
  ].join("\n");
}
