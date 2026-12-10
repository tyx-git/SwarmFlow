/**
 * bash 工具：在工作区根执行命令。
 *
 * 两种模式：
 * - 前台（默认）：300 秒截止；命令结束就返回，到期仍未结束则杀掉整棵进程树并按 BashTimedOut 失败。
 * - 后台（background: true）：立即返回 shell id、pid、日志路径与可直接复制的终止命令；
 *   同一时刻只允许一个后台命令（BashShellBusy），硬上限 3 小时，结果由 await_event 取回。
 *
 * 失败语义：命令结果就是工具结果。非零退出 → BashNonzeroExit，被信号杀死 → BashKilled，
 * 到期被杀 → BashTimedOut；三种失败都保留已经捕获的 stdout/stderr 与 meta.exitCode。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  BASH_BACKGROUND_MAX_TIMEOUT,
  BASH_MAX_BACKGROUND_JOBS,
  BASH_MAX_BUFFER_BYTES,
  BASH_MAX_OUTPUT_CHARS,
  BASH_MAX_TIMEOUT,
  BASH_SPILL_KEEP_LAST,
  BASH_TIMEOUT_KILL_SIGNAL,
} from "../env.js";
import { appError, DataCode, err, failure, ok } from "../error/base.js";
import {
  buildChildEnv,
  buildInvocation,
  getTerminal,
  killProcessTree,
  type Terminal,
} from "../platform/whatshell.js";
import { listJobs, registerJob, settleJob } from "./share/jobs.js";
import type { ToolContext, ToolOutcome, ToolResult } from "./share/types.js";
import { truncateMiddle } from "./share/outlimit.js";

export interface BashInput {
  command: string;
  background?: boolean;
}

/** 测试用：覆盖前台截止时间与后台硬上限，生产一律用 env.ts 的默认值。 */
interface BashLimits {
  foregroundMs?: number;
  backgroundMs?: number;
}

interface CommandOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  droppedBytes: number;
  failureLine?: string;
}

interface StreamCapture {
  chunks: Buffer[];
  bytes: number;
  dropped: number;
  append(chunk: Buffer): void;
  text(): string;
}

let backgroundCounter = 0;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 单条流的内存上限：超出部分直接丢弃并计数，避免失控命令把内存吃光。
function createCapture(): StreamCapture {
  const capture: StreamCapture = {
    chunks: [],
    bytes: 0,
    dropped: 0,
    append(chunk: Buffer): void {
      const remaining = BASH_MAX_BUFFER_BYTES - capture.bytes;
      if (remaining <= 0) {
        capture.dropped += chunk.length;
        return;
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      capture.chunks.push(slice);
      capture.bytes += slice.length;
      capture.dropped += chunk.length - slice.length;
    },
    text(): string {
      return Buffer.concat(capture.chunks).toString("utf8");
    },
  };
  return capture;
}

// 单条流的上下文预算：保留头尾、中间丢弃。
function formatStreamOutput(text: string): string {
  return truncateMiddle(text, BASH_MAX_OUTPUT_CHARS);
}

function pruneSpillFiles(directory: string, keep: number): void {
  try {
    const files = readdirSync(directory)
      .filter((name) => name.endsWith(".log"))
      .map((name) => {
        const fullPath = join(directory, name);
        return { fullPath, mtimeMs: statSync(fullPath).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const file of files.slice(keep)) {
      try {
        unlinkSync(file.fullPath);
      } catch {
        // 清理失败不影响本次输出。
      }
    }
  } catch {
    // 目录不存在或不可读时直接跳过。
  }
}

// TODO(session-artifacts): 会话产物目录落地后改写到 .swarmflow/<session-id>/bash-output/。
function spillOutputToFile(baseDir: string, prefix: string, content: string): string | null {
  try {
    const outputDir = join(baseDir, "bash-output");
    mkdirSync(outputDir, { recursive: true });
    const filePath = join(outputDir, `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}.log`);
    writeFileSync(filePath, content, "utf8");
    pruneSpillFiles(outputDir, BASH_SPILL_KEEP_LAST);
    return filePath;
  } catch {
    return null;
  }
}

function buildCommandResult(workspaceRoot: string, outcome: CommandOutcome): ToolResult {
  const parts: string[] = [];
  if (outcome.failureLine !== undefined) parts.push(outcome.failureLine);
  parts.push(`STDOUT:\n${formatStreamOutput(outcome.stdout)}`);
  parts.push(`STDERR:\n${formatStreamOutput(outcome.stderr)}`);
  parts.push(`Exit Code: ${outcome.exitCode === null ? "null" : outcome.exitCode}`);
  if (outcome.signal !== null) parts.push(`Signal: ${outcome.signal}`);

  let text = parts.join("\n\n");
  let spillPath: string | undefined;
  const truncated =
    outcome.stdout.length > BASH_MAX_OUTPUT_CHARS ||
    outcome.stderr.length > BASH_MAX_OUTPUT_CHARS ||
    outcome.droppedBytes > 0;

  if (truncated) {
    const full = ["[full command output]", "STDOUT:", outcome.stdout, "STDERR:", outcome.stderr].join(
      "\n\n",
    );
    const spilled = spillOutputToFile(join(workspaceRoot, ".tmp"), "bash", full);
    if (spilled) {
      spillPath = spilled;
      text += `\n\nFull untruncated output saved to: ${spilled}`;
    }
    if (outcome.droppedBytes > 0) {
      text +=
        `\n\n[ ${outcome.droppedBytes.toLocaleString()} bytes dropped: per-stream buffer limit ` +
        `${BASH_MAX_BUFFER_BYTES.toLocaleString()} bytes reached ]`;
    }
  }

  return {
    content: [{ type: "text", text }],
    meta: {
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs,
      ...(outcome.signal !== null ? { signal: outcome.signal } : {}),
      ...(spillPath ? { spillPath } : {}),
    },
  };
}

function spawnCommand(command: string, terminal: Terminal, ctx: ToolContext): ChildProcess {
  const invocation = buildInvocation(terminal, command);
  return spawn(invocation.command, invocation.args, {
    cwd: ctx.workspaceRoot,
    env: buildChildEnv(terminal),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    // POSIX 下让子进程自成进程组，超时才可能整组杀掉。
    detached: process.platform !== "win32",
  });
}

// 模型可以用现成的 shell 命令终止后台进程，因此不提供专用的 kill 工具。
function stopCommandHint(pid: number | undefined): string | undefined {
  if (pid === undefined) return undefined;
  return process.platform === "win32"
    ? `taskkill /PID ${pid} /T /F`
    : `kill -TERM -${pid}`;
}

// 后台日志：头部记录命令与起始时间，后续输出直接追加。
// TODO(session-artifacts): 会话 id 落地后移到 .swarmflow/<session-id>/shells/<shell-id>.log。
function createShellLog(
  workspaceRoot: string,
  id: string,
  command: string,
  startedAt: number,
): string {
  const shellDir = join(workspaceRoot, ".swarmflow", "shells");
  mkdirSync(shellDir, { recursive: true });
  const logPath = join(shellDir, `${id}.log`);
  writeFileSync(
    logPath,
    [
      `==== ${id} ====`,
      `command: ${command}`,
      `cwd: ${workspaceRoot}`,
      `started: ${new Date(startedAt).toISOString()}`,
      "",
    ].join("\n"),
    "utf8",
  );
  return logPath;
}

function appendLog(logPath: string, text: string): void {
  try {
    appendFileSync(logPath, text, "utf8");
  } catch {
    // 日志写失败只丢弃这段文本，不影响工具结果。
  }
}

function codeForCommand(
  timedOut: boolean,
  exitCode: number | null,
): DataCode | undefined {
  if (timedOut) return DataCode.BashTimedOut;
  if (exitCode === null) return DataCode.BashKilled;
  return exitCode === 0 ? undefined : DataCode.BashNonzeroExit;
}

/** 命令结束后的正文与错误码；前台和后台只差把这份结果交给谁。 */
function completeCommand(input: {
  workspaceRoot: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: number;
  droppedBytes: number;
  timedOut: boolean;
  limitSeconds: number;
}): { result: ToolResult; code?: DataCode } {
  const failureLine = input.timedOut
    ? `Error: Command did not finish within ${input.limitSeconds}s and was killed.`
    : input.exitCode === null
      ? `Error: Command was killed by ${input.signal ?? "a signal"}.`
      : input.exitCode !== 0
        ? `Error: Command exited with code ${input.exitCode}`
        : undefined;

  const result = buildCommandResult(input.workspaceRoot, {
    stdout: input.stdout,
    stderr: input.stderr,
    exitCode: input.exitCode,
    signal: input.signal,
    durationMs: Date.now() - input.startedAt,
    droppedBytes: input.droppedBytes,
    ...(failureLine !== undefined ? { failureLine } : {}),
  });

  const code = codeForCommand(input.timedOut, input.exitCode);
  return code === undefined ? { result } : { result, code };
}

async function runForeground(
  command: string,
  terminal: Terminal,
  ctx: ToolContext,
  budgetMs: number,
): Promise<ToolOutcome> {
  const startedAt = Date.now();
  const budgetSeconds = Math.max(1, Math.round(budgetMs / 1000));

  return await new Promise<ToolOutcome>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnCommand(command, terminal, ctx);
    } catch (cause) {
      resolve(err(appError(DataCode.BashSpawnFailed, errorText(cause), cause)));
      return;
    }

    const stdout = createCapture();
    const stderr = createCapture();
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settle = (outcome: ToolOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(outcome);
    };

    child.stdout?.on("data", (chunk: Buffer) => stdout.append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.append(chunk));

    child.on("close", (exitCode, signal) => {
      const { result, code } = completeCommand({
        workspaceRoot: ctx.workspaceRoot,
        stdout: stdout.text(),
        stderr: stderr.text(),
        exitCode,
        signal,
        startedAt,
        droppedBytes: stdout.dropped + stderr.dropped,
        timedOut,
        limitSeconds: budgetSeconds,
      });
      settle(code === undefined ? ok(result) : err(failure(result, code)));
    });

    child.on("error", (cause) => {
      settle(err(appError(DataCode.BashSpawnFailed, errorText(cause), cause)));
    });

    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, BASH_TIMEOUT_KILL_SIGNAL);
    }, budgetMs);
  });
}

function startBackground(
  command: string,
  terminal: Terminal,
  ctx: ToolContext,
  capMs: number,
): ToolOutcome {
  // 串行：同时只允许 BASH_MAX_BACKGROUND_JOBS 个后台命令。
  const active = listJobs().filter((job) => job.running && job.kind === "shell");
  if (active.length >= BASH_MAX_BACKGROUND_JOBS) {
    return err(
      appError(
        DataCode.BashShellBusy,
        `Background shell '${active[0].id}' is still running; call await_event() to collect it ` +
          "(or stop it with the command printed when it started) before starting another.",
      ),
    );
  }

  const startedAt = Date.now();
  const id = `shell-${++backgroundCounter}`;

  let logPath: string;
  try {
    logPath = createShellLog(ctx.workspaceRoot, id, command, startedAt);
  } catch (cause) {
    return err(appError(DataCode.BashSpawnFailed, errorText(cause), cause));
  }

  let child: ChildProcess;
  try {
    child = spawnCommand(command, terminal, ctx);
  } catch (cause) {
    return err(appError(DataCode.BashSpawnFailed, errorText(cause), cause));
  }

  const job = registerJob({ id, kind: "shell", summary: command });

  const stdout = createCapture();
  const stderr = createCapture();
  let timedOut = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const append = (capture: StreamCapture, chunk: Buffer): void => {
    capture.append(chunk);
    appendLog(logPath, chunk.toString("utf8"));
  };

  child.stdout?.on("data", (chunk: Buffer) => append(stdout, chunk));
  child.stderr?.on("data", (chunk: Buffer) => append(stderr, chunk));

  child.on("close", (exitCode, signal) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);

    appendLog(logPath, `\nExit Code: ${exitCode === null ? "null" : exitCode}\n`);

    const { result, code } = completeCommand({
      workspaceRoot: ctx.workspaceRoot,
      stdout: stdout.text(),
      stderr: stderr.text(),
      exitCode,
      signal,
      startedAt,
      droppedBytes: stdout.dropped + stderr.dropped,
      timedOut,
      limitSeconds: Math.round(capMs / 1000),
    });

    const meta = result.meta ? { meta: result.meta } : {};
    settleJob(
      job.id,
      code === undefined
        ? { ok: true, content: result.content, ...meta }
        : { ok: false, code, content: result.content, ...meta },
    );
  });

  child.on("error", (cause) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    settleJob(job.id, {
      ok: false,
      code: DataCode.BashSpawnFailed,
      content: [{ type: "text", text: `Error: ${errorText(cause)}` }],
    });
  });

  timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child, BASH_TIMEOUT_KILL_SIGNAL);
  }, capMs);

  const lines = [
    `Started background shell '${id}'.`,
    `command: ${command}`,
    `pid: ${child.pid ?? "unknown"}`,
    `log: ${logPath}`,
    `It is still running. Call await_event() to get its exit code and output; ` +
      `read_file(tail_lines=200, path='${logPath}') shows the log so far.`,
  ];
  const stop = stopCommandHint(child.pid);
  if (stop !== undefined) lines.push(`To stop it, run: ${stop}`);
  if (capMs > 0) lines.push(`It is killed automatically after ${Math.round(capMs / 1000)}s.`);

  return ok<ToolResult>({
    content: [{ type: "text", text: lines.join("\n") }],
    meta: {
      background: true,
      shellId: id,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
      logPath,
      startedAt,
    },
  });
}

export async function executeBash(
  input: BashInput,
  ctx: ToolContext,
  limits: BashLimits = {},
): Promise<ToolOutcome> {
  const command = input.command.trim();

  let terminal: Terminal;
  try {
    terminal = getTerminal();
  } catch (cause) {
    return err(appError(DataCode.BashNoShell, errorText(cause), cause));
  }

  return input.background === true
    ? startBackground(command, terminal, ctx, limits.backgroundMs ?? BASH_BACKGROUND_MAX_TIMEOUT * 1000)
    : await runForeground(command, terminal, ctx, limits.foregroundMs ?? BASH_MAX_TIMEOUT * 1000);
}