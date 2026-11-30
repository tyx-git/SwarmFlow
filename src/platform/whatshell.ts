/**
 * 终端检测：决定 bash 工具在哪种 shell 里执行命令。
 *
 * 只做文件存在性探测，不启动子进程（避免 `where`/`which` 的冷启动开销）。
 * Windows 依次尝试 Git Bash、PowerShell 7+、Windows PowerShell；
 * POSIX 依次尝试 bash、sh。结果在进程内缓存，getTerminal() 供工具层复用。
 */

import { spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export type ShellKind = "bash" | "sh" | "pwsh" | "powershell";

export interface Terminal {
  kind: ShellKind;
  path: string;
  isPowerShell: boolean;
}

const POSIX_BASH_CANDIDATES = [
  "/bin/bash",
  "/usr/bin/bash",
  "/usr/local/bin/bash",
  "/opt/homebrew/bin/bash",
] as const;

// 只转发这些环境变量给模型命令，避免把 API key 之类的秘密泄漏给 `env`/`set`。
const COMMON_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "PATHEXT",
  "LANG",
  "LANGUAGE",
  "TERM",
  "COLORTERM",
  "TZ",
  "NO_COLOR",
  "CI",
  "USER",
  "USERNAME",
  "SHELL",
  "SSH_AUTH_SOCK",
  "DISPLAY",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;

const POWERSHELL_ENV_EXTRAS = ["PSModulePath"] as const;
const GIT_BASH_ENV_EXTRAS = ["MSYSTEM", "MSYS2_ENV_CONV_EXCL", "MSYS2_ARG_CONV_EXCL"] as const;

const PS_UTF8_PREFIX = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); ";
const PS_LEADING_KEYWORD_RE = /^\s*(?:using|param)\b/;

function stripOuterQuotes(value: string): string {
  return value.replace(/^"(.*)"$/, "$1");
}

function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const separator = platform === "win32" ? ";" : ":";
  return (env["PATH"] ?? "")
    .split(separator)
    .map(stripOuterQuotes)
    .filter((entry) => entry.length > 0);
}

function findOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  name: string,
  exists: (candidate: string) => boolean,
): string | null {
  for (const entry of pathEntries(env, platform)) {
    const candidate = join(entry, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function detectWin32(
  env: NodeJS.ProcessEnv,
  exists: (candidate: string) => boolean,
): Terminal | null {
  // 1) 从 Git Bash 启动：MSYSTEM 已设置，且 SHELL 指向真实存在的 bash.exe。
  const msystem = env["MSYSTEM"];
  const envShell = env["SHELL"];
  if (msystem && envShell && exists(envShell)) {
    return { kind: "bash", path: envShell, isPowerShell: false };
  }

  // 2) 由 PATH 上的 git.exe 反推 Git for Windows 的 bin/bash.exe。
  //    不直接用 PATH 上的 bash.exe：那可能是 WSL 的 System32\bash.exe。
  for (const entry of pathEntries(env, "win32")) {
    if (!exists(join(entry, "git.exe"))) continue;
    const candidate = join(dirname(entry), "bin", "bash.exe");
    if (exists(candidate)) return { kind: "bash", path: candidate, isPowerShell: false };
  }

  // 3) 常见安装目录。
  const programFiles = [env["ProgramFiles"], env["ProgramFiles(x86)"], env["ProgramW6432"]]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const base of programFiles) {
    const candidate = join(base, "Git", "bin", "bash.exe");
    if (exists(candidate)) return { kind: "bash", path: candidate, isPowerShell: false };
  }

  // 4) PowerShell 7+，再退到 Windows PowerShell。
  const pwsh = findOnPath(env, "win32", "pwsh.exe", exists);
  if (pwsh) return { kind: "pwsh", path: pwsh, isPowerShell: true };

  const powershell = findOnPath(env, "win32", "powershell.exe", exists);
  if (powershell) return { kind: "powershell", path: powershell, isPowerShell: true };

  const systemRoot = env["SystemRoot"] ?? env["SYSTEMROOT"];
  if (systemRoot) {
    const fallback = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (exists(fallback)) return { kind: "powershell", path: fallback, isPowerShell: true };
  }

  return null;
}

function detectPosix(exists: (candidate: string) => boolean): Terminal | null {
  for (const candidate of POSIX_BASH_CANDIDATES) {
    if (exists(candidate)) return { kind: "bash", path: candidate, isPowerShell: false };
  }
  if (exists("/bin/sh")) return { kind: "sh", path: "/bin/sh", isPowerShell: false };
  return null;
}

/**
 * 纯检测函数：注入 env/platform/exists，便于单测；生产路径见 getTerminal()。
 * 找不到任何受支持的 shell 时返回 null。
 */
export function detectTerminal(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (candidate: string) => boolean,
): Terminal | null {
  return platform === "win32" ? detectWin32(env, exists) : detectPosix(exists);
}

let cachedTerminal: Terminal | null | undefined;

/** 返回当前机器的终端；懒加载并缓存。找不到时抛出可操作的错误。 */
export function getTerminal(): Terminal {
  if (cachedTerminal === undefined) {
    cachedTerminal = detectTerminal(process.env, process.platform, existsSync);
  }
  if (cachedTerminal === null) {
    throw new Error(
      "No supported shell found: install Git Bash for Windows, PowerShell 7+ (pwsh), " +
        "or make sure /bin/bash exists.",
    );
  }
  return cachedTerminal;
}

/** 把命令包装成对应 shell 的 argv；PowerShell 需要 UTF-8 输出前缀。 */
export function buildInvocation(
  terminal: Terminal,
  command: string,
): { command: string; args: string[] } {
  if (!terminal.isPowerShell) {
    return { command: terminal.path, args: ["-c", command] };
  }
  // PowerShell 进程默认以 0 退出：必须显式转发命令的 $LASTEXITCODE，
  // 否则 bash 工具永远看不到非零退出码。using/param 开头的脚本保持原样
  // （它们本就不能带前缀，也不适合再拼接语句）。
  const leadingKeyword = PS_LEADING_KEYWORD_RE.test(command);
  const body = leadingKeyword
    ? command
    : `${PS_UTF8_PREFIX}${command}; exit $LASTEXITCODE`;
  return {
    command: terminal.path,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", body],
  };
}

/**
 * 构造子进程环境：只复制白名单变量（含 LC_* 前缀），
 * 防止模型执行的命令通过 `env`/`set` 读到项目的 API key。
 */
export function buildChildEnv(
  terminal: Terminal,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const allowed = new Set<string>(COMMON_ENV_KEYS);
  const extras = terminal.isPowerShell ? POWERSHELL_ENV_EXTRAS : GIT_BASH_ENV_EXTRAS;
  for (const key of extras) allowed.add(key);

  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (allowed.has(key) || key.startsWith("LC_")) result[key] = value;
  }

  // Windows 上 PATH 缺失会导致连 cmd.exe 都起不来，补一个最小默认值。
  if (process.platform === "win32" && !result["PATH"]) {
    const systemRoot = result["SystemRoot"] ?? "C:\\Windows";
    result["PATH"] = `${join(systemRoot, "System32")};${systemRoot}`;
  }

  return result;
}

/** 终止整个进程组/进程树；Windows 用 taskkill，POSIX 用负 PID。 */
export function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGKILL",
): void {
  const pid = child.pid;
  if (!pid) return;

  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

/**
 * 生成注入系统提示的 shell 注释，让模型知道该用 bash 还是 PowerShell 语法。
 * TODO(shell-notes): 系统提示接线时使用；当前没有调用方。
 */
export function buildShellNotes(kind: ShellKind): string {
  if (kind === "bash" || kind === "sh") {
    return "> **Shell: bash** — all `bash` tool commands run through bash in the workspace root.";
  }

  const edition = kind === "pwsh" ? "PowerShell 7+" : "Windows PowerShell 5.1";
  const chainNote = kind === "pwsh"
    ? "Chain dependent commands with `&&` (PowerShell 7+) or `cmd1; if ($?) { cmd2 }`."
    : "Chain dependent commands with `cmd1; if ($?) { cmd2 }` — Windows PowerShell 5.1 does **NOT** support `&&`.";
  return (
    `> **Shell: ${edition}** — all \`bash\` tool commands run through PowerShell in the workspace root. ` +
    "Use cmdlets, `$env:NAME` for environment variables, `&` to invoke, and backticks for line continuation. " +
    chainNote
  );
}
