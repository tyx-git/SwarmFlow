/** Windows intools rg 二进制的安全调用层。 */

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { SEARCH_BUDGET_MS, SEARCH_OUTPUT_CHAR_CAP, SEARCH_STDERR_TAIL_CHARS } from "../../../env.js";
import { TOOLS_DIR } from "../../intools-paths.js";

export interface NativeSearchResult {
  available: boolean;
  content: string;
  /** 非空表示 rg 本身失败（内存不足、被杀、退出码异常）；content 不再承载错误文本。 */
  error?: string;
}

/**
 * 定位随包分发的 rg 二进制。
 *
 * 两条路径：源码/dist 运行按 tools 目录解析；SEA 单文件运行时 import.meta.url
 * 指向可执行文件本身，模块目录推导会落空，因此再按 process.execPath 的同级
 * 目录查找（构建脚本把 intools 放在 exe 旁边）。
 *
 * 不回退到 `process.cwd()`：否则在缺少随包二进制的安装里可能执行用户项目中
 * 的同名文件。找不到时返回 null，调用方回退到内置 JS 实现。
 */
export function resolveBundledSearchExecutable(
  toolsDir: string = TOOLS_DIR,
  execPath: string = process.execPath,
): string | null {
  if (process.platform !== "win32") return null;
  const candidates = [
    path.join(toolsDir, "intools", "ripgrep", "rg.exe"),
    // SEA 单文件：import.meta.url 指向 exe，改按 exe 同级查找
    path.join(path.dirname(execPath), "intools", "ripgrep", "rg.exe"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function runSearch(
  executable: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  envOverrides?: NodeJS.ProcessEnv,
  outputCap = SEARCH_OUTPUT_CHAR_CAP,
): Promise<{ content: string; error?: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ content: "", error: "Search was cancelled." });
      return;
    }
    const child = spawn(executable, [...args], {
      cwd,
      windowsHide: true,
      env: { ...process.env, ...envOverrides },
      signal,
    });
    let stdout = "";
    let stderr = "";
    let outputChars = 0;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, SEARCH_BUDGET_MS);
    const finish = (content: string, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(error === undefined ? { content } : { content, error });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      outputChars += chunk.length;
      stdout += chunk;
      if (outputChars > outputCap) child.kill();
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > SEARCH_STDERR_TAIL_CHARS) stderr = stderr.slice(-SEARCH_STDERR_TAIL_CHARS);
    });
    child.once("error", (error) => finish("", error.message));
    child.once("close", (code) => {
      if (timedOut) {
        finish(`${stdout.slice(0, outputCap)}\n\n[Search stopped after ${SEARCH_BUDGET_MS}ms.]`);
        return;
      }
      if (signal?.aborted) {
        finish(`${stdout.slice(0, outputCap)}\n\n[Search cancelled.]`);
        return;
      }
      if (outputChars > outputCap) {
        finish(`${stdout.slice(0, outputCap)}\n\n[Output truncated at ${outputCap} characters.]`);
        return;
      }
      if (code === 0) {
        finish(stdout.trimEnd() || "No matches found.");
        return;
      }
      if (code === 1) {
        finish(stdout.trimEnd() || "No matches found.");
        return;
      }
      finish(
        "",
        stderr.trim() || `${path.basename(executable)} exited with code ${code ?? "unknown"}.`,
      );
    });
  });
}

/** options.args 由 grep.ts 的 bundledRgArgs 生成，不接受模型直传参数。 */
export async function runBundledRg(options: {
  patterns: string[];
  root: string;
  args: string[];
  signal?: AbortSignal;
  /** JSON 事件流需要比最终文本更大的原始预算；最终输出仍由调用方截断。 */
  outputCap?: number;
}): Promise<NativeSearchResult> {
  const executable = resolveBundledSearchExecutable();
  if (!executable) return { available: false, content: "" };
  const rootIsDirectory = statSync(options.root).isDirectory();
  const cwd = rootIsDirectory ? options.root : path.dirname(options.root);
  // 用绝对路径作为搜索目标，让 rg 输出绝对路径，与内置 JS 实现一致。
  // rg 没有 --absolute-path，若传 "." 会输出 `.\a.ts` 这类相对路径，
  // 模型拿它去 read_file 会基于错误的工作目录解析。
  const target = options.root;
  const args = ["--no-config", ...options.args, "--color", "never"];
  for (const pattern of options.patterns) args.push("-e", pattern);
  args.push(target);
  const outcome = await runSearch(
    executable,
    args,
    cwd,
    options.signal,
    { RIPGREP_CONFIG_PATH: "" },
    options.outputCap,
  );
  return outcome.error === undefined
    ? { available: true, content: outcome.content }
    : { available: true, content: outcome.content, error: outcome.error };
}
