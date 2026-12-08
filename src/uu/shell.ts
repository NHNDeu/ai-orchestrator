import type { UuExecMode, UuShell } from "./types.js";

const SMALL_B64_THRESHOLD = 2400;
const CHUNK_SIZE_B64 = 1800;
const CMD_CHUNK_SIZE_B64 = 1400;

export function defaultManagedSessionName(shell: UuShell): string {
  switch (shell) {
    case "powershell":
      return "orch-pwsh";
    case "cmd":
      return "orch-cmd";
    case "zsh":
      return "orch-zsh";
    case "bash":
      return "orch-bash";
  }
}

export function defaultShellForPlatform(platform: string): UuShell {
  const p = platform.toLowerCase();
  if (p.includes("mac") || p.includes("darwin")) return "zsh";
  if (p.includes("linux")) return "bash";
  return "powershell";
}

/**
 * Build a readiness probe whose split literal will never match the echoed input line.
 */
export function buildReadyProbe(shell: UuShell, probeId: string): string {
  const halfA = "__UU_";
  const halfB = `READY_${probeId}__`;
  if (shell === "powershell") {
    return `Write-Output ("${halfA}" + "${halfB}")\r`;
  }
  if (shell === "cmd") {
    return `echo ${halfA}^${halfB}\r`;
  }
  return `printf '\\n${halfA}%s\\n' '${halfB}'\n`;
}

function splitChunks(str: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

function escapePsSingle(str: string): string {
  return str.replace(/'/g, "''");
}

function escapeShSingle(str: string): string {
  return str.replace(/'/g, "'\\''");
}

function isValidEnvKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

export interface BuildWrappedOptions {
  shell: UuShell;
  command: string;
  reqId: string;
  mode?: UuExecMode;
  cwd?: string;
  env?: Record<string, string>;
}

/**
 * Wrap an arbitrary multi-line command with Base64 encoding, optional chunked
 * upload for large scripts (>2KB), persistent or isolated execution, per-call
 * cwd/env scoping, and split-marker framing carrying exitCode + base64 cwd.
 *
 * Returns an array of lines to write sequentially to the PTY so no single line
 * ever hits Windows 8191-char command-line or ConPTY input buffer limits.
 */
export function buildWrappedCommandLines(opts: BuildWrappedOptions): string[] {
  const { shell, command, reqId, cwd, env } = opts;
  const mode: UuExecMode = shell === "cmd" ? "isolated" : (opts.mode ?? "persistent");
  const beginSuffix = `BEGIN_${reqId}__`;
  const endPrefix = `END_${reqId}_`;

  if (shell === "powershell") {
    // UTF-8 with BOM so Windows PowerShell 5.1 parses Chinese/Unicode scripts cleanly
    const bomPrefixed = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(command, "utf8"),
    ]);
    const b64 = bomPrefixed.toString("base64");
    const writes: string[] = [];

    const setupLines: string[] = [
      `$__u_p = Join-Path $env:TEMP "uu_orch_${reqId}.ps1"`,
    ];

    if (b64.length <= SMALL_B64_THRESHOLD) {
      setupLines.push(
        `[IO.File]::WriteAllBytes($__u_p, [Convert]::FromBase64String('${b64}'))`,
      );
    } else {
      const b64PathVar = `$__u_b = Join-Path $env:TEMP "uu_orch_${reqId}.b64"`;
      writes.push(`${b64PathVar}; Remove-Item -LiteralPath $__u_b -Force -ErrorAction SilentlyContinue\r`);
      for (const chunk of splitChunks(b64, CHUNK_SIZE_B64)) {
        writes.push(`[IO.File]::AppendAllText($__u_b, '${chunk}')\r`);
      }
      setupLines.push(
        `[IO.File]::WriteAllBytes($__u_p, [Convert]::FromBase64String([IO.File]::ReadAllText($__u_b)))`,
        `Remove-Item -LiteralPath $__u_b -Force -ErrorAction SilentlyContinue`,
      );
    }

    const envEntries = Object.entries(env ?? {}).filter(([k]) => isValidEnvKey(k));
    const envSetup: string[] = [];
    const envCleanup: string[] = [];
    if (envEntries.length > 0) {
      envSetup.push(`$__u_env_old = @{}`);
      for (const [k, v] of envEntries) {
        envSetup.push(
          `$__u_env_old['${k}'] = [Environment]::GetEnvironmentVariable('${k}', 'Process'); [Environment]::SetEnvironmentVariable('${k}', '${escapePsSingle(v)}', 'Process')`,
        );
      }
      envCleanup.push(
        `foreach ($__u_k in $__u_env_old.Keys) { [Environment]::SetEnvironmentVariable($__u_k, $__u_env_old[$__u_k], 'Process') }`,
      );
    }

    const cwdPush = cwd
      ? `$__u_pushed = $false; Push-Location -LiteralPath '${escapePsSingle(cwd)}'; $__u_pushed = $true`
      : "";
    const cwdPop = cwd
      ? `if ($__u_pushed) { Pop-Location -ErrorAction SilentlyContinue }`
      : "";

    const invokeExpr =
      mode === "isolated"
        ? `& powershell.exe -ExecutionPolicy Bypass -File $__u_p`
        : `. $__u_p`;

    const execParts = [
      ...setupLines,
      `try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}`,
      `Write-Output ("__UU_" + "${beginSuffix}")`,
      `$__u_ec = 0`,
      ...envSetup,
      `try {`,
      ...(cwdPush ? [`  ${cwdPush}`] : []),
      `  $global:LASTEXITCODE = 0`,
      `  ${invokeExpr}`,
      `  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { $__u_ec = [int]$LASTEXITCODE } elseif (-not $?) { $__u_ec = 1 }`,
      `} catch {`,
      `  Write-Output ($_ | Out-String)`,
      `  $__u_ec = 1`,
      `} finally {`,
      ...(cwdPop ? [`  ${cwdPop}`] : []),
      ...envCleanup.map((l) => `  ${l}`),
      `  Remove-Item -LiteralPath $__u_p -Force -ErrorAction SilentlyContinue`,
      `}`,
      `$__u_cwd_b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path))`,
      `Write-Output ("__UU_" + "${endPrefix}" + $__u_ec + "_" + $__u_cwd_b64 + "__")`,
    ];

    writes.push(`${execParts.join("; ")}\r`);
    return writes;
  }

  if (shell === "cmd") {
    const crlfCmd = command.replace(/\r?\n/g, "\r\n");
    const b64 = Buffer.from(crlfCmd, "utf8").toString("base64");
    const envEntries = Object.entries(env ?? {}).filter(([k]) => isValidEnvKey(k));
    const envLines = envEntries.map(
      ([k, v]) =>
        `[Environment]::SetEnvironmentVariable('${k}', '${escapePsSingle(v)}', 'Process')`,
    );
    const cwdSetup = cwd
      ? `Set-Location -LiteralPath '${escapePsSingle(cwd)}'`
      : "";

    // Small script fast path via single EncodedCommand
    if (b64.length <= 1600 && envLines.length === 0 && !cwd) {
      const psInner = [
        `$p = Join-Path $env:TEMP 'uu_orch_${reqId}.cmd'`,
        `[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('${b64}'))`,
        `Write-Output ('__UU_' + '${beginSuffix}')`,
        `$ec = 0`,
        `try { & cmd.exe /D /V:OFF /S /C ('"' + $p + '"'); $ec = [int]$LASTEXITCODE } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }`,
        `$cb = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path))`,
        `Write-Output ('__UU_' + '${endPrefix}' + $ec + '_' + $cb + '__')`,
      ].join("; ");
      const psB64 = Buffer.from(psInner, "utf16le").toString("base64");
      return [`powershell.exe -NoProfile -EncodedCommand ${psB64}\r`];
    }

    // Large script or cwd/env path: chunk b64 into temp .b64 file so every CMD line << 8191 chars
    const writes: string[] = [];
    const b64File = `%TEMP%\\uu_orch_${reqId}.b64`;
    writes.push(`del /f /q "${b64File}" 2>nul\r`);
    for (const chunk of splitChunks(b64, CMD_CHUNK_SIZE_B64)) {
      writes.push(`echo|set /p="${chunk}">>"${b64File}"\r`);
    }
    const psInner = [
      `$b = Join-Path $env:TEMP 'uu_orch_${reqId}.b64'`,
      `$p = Join-Path $env:TEMP 'uu_orch_${reqId}.cmd'`,
      `[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String(([IO.File]::ReadAllText($b) -replace '\\s','')))`,
      `Remove-Item -LiteralPath $b -Force -ErrorAction SilentlyContinue`,
      ...envLines,
      ...(cwdSetup ? [cwdSetup] : []),
      `Write-Output ('__UU_' + '${beginSuffix}')`,
      `$ec = 0`,
      `try { & cmd.exe /D /V:OFF /S /C ('"' + $p + '"'); $ec = [int]$LASTEXITCODE } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }`,
      `$cb = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path))`,
      `Write-Output ('__UU_' + '${endPrefix}' + $ec + '_' + $cb + '__')`,
    ].join("; ");
    const psB64 = Buffer.from(psInner, "utf16le").toString("base64");
    writes.push(`powershell.exe -NoProfile -EncodedCommand ${psB64}\r`);
    return writes;
  }

  // zsh or bash (macOS / Linux)
  const lfCmd = command.replace(/\r\n/g, "\n");
  const b64 = Buffer.from(lfCmd, "utf8").toString("base64");
  const writes: string[] = [];
  const decodeParts: string[] = [`__u_f="/tmp/uu_orch_${reqId}.sh"`];

  if (b64.length <= SMALL_B64_THRESHOLD) {
    decodeParts.push(
      `printf '%s' '${b64}' | (base64 -d 2>/dev/null || base64 -D) > "$__u_f"`,
    );
  } else {
    writes.push(`__u_b="/tmp/uu_orch_${reqId}.b64"; rm -f "$__u_b"\n`);
    for (const chunk of splitChunks(b64, CHUNK_SIZE_B64)) {
      writes.push(`printf '%s' '${chunk}' >> "$__u_b"\n`);
    }
    decodeParts.push(
      `(base64 -d "$__u_b" 2>/dev/null || base64 -D "$__u_b") > "$__u_f"`,
      `rm -f "$__u_b"`,
    );
  }

  const envEntries = Object.entries(env ?? {}).filter(([k]) => isValidEnvKey(k));
  const runner = shell === "zsh" ? "/bin/zsh" : "/bin/bash";

  let execBlock: string;
  if (mode === "isolated") {
    const subParts: string[] = [];
    if (cwd) subParts.push(`cd -- '${escapeShSingle(cwd)}'`);
    for (const [k, v] of envEntries) {
      subParts.push(`export ${k}='${escapeShSingle(v)}'`);
    }
    subParts.push(
      `LC_ALL=\${LC_ALL:-en_US.UTF-8} LANG=\${LANG:-en_US.UTF-8} ${runner} "$__u_f"`,
    );
    execBlock = `( ${subParts.join(" && ")} ); __u_ec=$?`;
  } else {
    // Persistent mode: source directly in current top-level shell
    const pre: string[] = [];
    const post: string[] = [];
    if (cwd) {
      pre.push(`__u_prev_cwd="$PWD"; cd -- '${escapeShSingle(cwd)}'`);
      post.push(`cd -- "$__u_prev_cwd" 2>/dev/null || true`);
    }
    for (const [k, v] of envEntries) {
      pre.push(
        `if [ -n "\${${k}+x}" ]; then __u_old_${k}="\${${k}}"; __u_had_${k}=1; else __u_had_${k}=0; fi; export ${k}='${escapeShSingle(v)}'`,
      );
      post.push(
        `if [ "$__u_had_${k}" = "1" ]; then export ${k}="$__u_old_${k}"; else unset ${k}; fi`,
      );
    }
    const body = [...pre, `. "$__u_f"`, `__u_ec=$?`, ...post].join("; ");
    execBlock = body;
  }

  const script = [
    ...decodeParts,
    `printf '\\n__UU_%s\\n' '${beginSuffix}'`,
    execBlock,
    `rm -f "$__u_f"`,
    `__u_cwd=$(printf '%s' "$PWD" | base64 | tr -d '\\r\\n')`,
    `printf '\\n__UU_%s%d_%s__\\n' '${endPrefix}' "$__u_ec" "$__u_cwd"`,
  ].join("; ");
  writes.push(`${script}\n`);
  return writes;
}

/**
 * Legacy single-string wrapper retained for compatibility.
 */
export function buildWrappedCommand(
  shell: UuShell,
  command: string,
  reqId: string,
): string {
  return buildWrappedCommandLines({
    shell,
    command,
    reqId,
    mode: shell === "cmd" ? "isolated" : "persistent",
  }).join("");
}
