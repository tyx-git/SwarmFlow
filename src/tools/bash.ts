/**
 * bash 工具：在工作区根执行命令。
 *
 * 关键语义：
 * - 只有 command 参数；工作目录固定为 ctx.workspaceRoot。
 * - 600 秒是截止时间（deadline），不是固定等待：进程 close 事件一到就返回。
 * - 截止时仍未结束 → 不杀进程，转后台：输出写入 .swarmflow/shells/<id>.log，
 *   结果返回 shell id 与日志绝对路径，供后期 await_event 监控。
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
  BASH_MAX_BUFFER_BYTES,
  BASH_MAX_OUTPUT_CHARS,
  BASH_MAX_TIMEOUT,
  BASH_SEED_OUTPUT_CHARS,
  BASH_SPILL_KEEP_LAST,
  BASH_TIMEOUT_KILL_SIGNAL,
  PermissionMode,
} from "../env.js";
import { appError, err, ok } from "../error/base.js";
import {
  buildChildEnv,
  buildInvocation,
  getTerminal,
  killProcessTree,
  type Terminal,
} from "../platform/whatshell.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolOutcome,
  ToolResult,
} from "./share/types.js";
import { truncateMiddle } from "./share/outlimit.js";

export interface BashInput {
  command: string;
}

interface BackgroundShell {
  id: string;
  logPath: string;
  startedAt: number;
  exited: boolean;
  exitCode: number | null;
}

// TODO(background-shell): 第二期交给 BackgroundShellManager：会话目录、kill_shell/await_event、
// 退出事件都应由管理器持有；当前只在模块内登记，进程重启后丢失。
const backgroundShells = new Map<string, BackgroundShell>();
let backgroundCounter = 0;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function streamText(chunks: readonly Buffer[]): string {
  return Buffer.concat(chunks).toString("utf8");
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

function buildSuccessResult(
  workspaceRoot: string,
  stdout: string,
  stderr: string,
  exitCode: number | null,
  durationMs: number,
  droppedBytes: number,
): ToolResult {
  const parts: string[] = [];
  if (exitCode !== null && exitCode !== 0) {
    parts.push(`ERROR: Command exited with code ${exitCode}`);
  }
  parts.push(`STDOUT:\n${formatStreamOutput(stdout)}`);
  parts.push(`STDERR:\n${formatStreamOutput(stderr)}`);
  parts.push(`EXIT CODE: ${exitCode === null ? "null" : exitCode}`);

  let text = parts.join("\n\n");
  let spillPath: string | undefined;
  const truncated =
    stdout.length > BASH_MAX_OUTPUT_CHARS ||
    stderr.length > BASH_MAX_OUTPUT_CHARS ||
    droppedBytes > 0;

  if (truncated) {
    const full = ["[full command output]", "STDOUT:", stdout, "STDERR:", stderr].join("\n\n");
    const spilled = spillOutputToFile(join(workspaceRoot, ".tmp"), "bash", full);
    if (spilled) {
      spillPath = spilled;
      text += `\n\nFull untruncated output saved to: ${spilled}`;
    }
    if (droppedBytes > 0) {
      text +=
        `\n\n[ ${droppedBytes.toLocaleString()} bytes dropped: per-stream buffer limit ` +
        `${BASH_MAX_BUFFER_BYTES.toLocaleString()} bytes reached ]`;
    }
  }

  return {
    content: [{ type: "text", text }],
    meta: {
      exitCode,
      durationMs,
      ...(spillPath ? { spillPath } : {}),
    },
  };
}

// TODO(session-artifacts): 会话 id 落地后移到 .swarmflow/<session-id>/shells/<shell-id>.log。
function createBackgroundShell(
  workspaceRoot: string,
  command: string,
  seedStdout: string,
  seedStderr: string,
  startedAt: number,
): BackgroundShell {
  const id = `shell-${++backgroundCounter}`;
  const shellDir = join(workspaceRoot, ".swarmflow", "shells");
  mkdirSync(shellDir, { recursive: true });
  const logPath = join(shellDir, `${id}.log`);

  const header = [
    `==== ${id} ====`,
    `command: ${command}`,
    `cwd: ${workspaceRoot}`,
    `started: ${new Date(startedAt).toISOString()}`,
    "",
  ].join("\n");
  writeFileSync(
    logPath,
    `${header}==== STDOUT (sync phase) ====\n${seedStdout}\n` +
      `==== STDERR (sync phase) ====\n${seedStderr}\n`,
    "utf8",
  );

  const entry: BackgroundShell = { id, logPath, startedAt, exited: false, exitCode: null };
  backgroundShells.set(id, entry);
  return entry;
}

export async function executeBash(
  input: BashInput,
  ctx: ToolContext,
  budgetMs: number = BASH_MAX_TIMEOUT * 1000,
): Promise<ToolOutcome> {
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (command.length === 0) {
    return err(appError("BASH_INVALID_ARGUMENT", "bash requires a non-empty 'command' string."));
  }

  let terminal: Terminal;
  try {
    terminal = getTerminal();
  } catch (cause) {
    return err(appError("BASH_NO_SHELL", errorText(cause), cause));
  }

  const invocation = buildInvocation(terminal, command);
  const startedAt = Date.now();

  return await new Promise<ToolOutcome>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: ctx.workspaceRoot,
        env: buildChildEnv(terminal),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (cause) {
      resolve(err(appError("BASH_SPAWN_FAILED", errorText(cause), cause)));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let droppedBytes = 0;
    let adopted: BackgroundShell | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settle = (outcome: ToolOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(outcome);
    };

    const appendChunk = (isStdout: boolean, chunk: Buffer): void => {
      if (adopted) {
        try {
          appendFileSync(adopted.logPath, chunk);
        } catch {
          // 后台日志写失败只丢弃该块，不影响工具结果。
        }
        return;
      }

      const used = isStdout ? stdoutBytes : stderrBytes;
      const remaining = BASH_MAX_BUFFER_BYTES - used;
      if (remaining <= 0) {
        droppedBytes += chunk.length;
        return;
      }

      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (isStdout) {
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      } else {
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
      droppedBytes += chunk.length - slice.length;
    };

    child.stdout?.on("data", (chunk: Buffer) => appendChunk(true, chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendChunk(false, chunk));

    child.on("close", (exitCode) => {
      if (adopted) {
        adopted.exited = true;
        adopted.exitCode = exitCode;
        try {
          appendFileSync(
            adopted.logPath,
            `\nEXIT CODE: ${exitCode === null ? "null" : exitCode}\n`,
            "utf8",
          );
        } catch {
          // 日志已不可写时不再追加。
        }
        return;
      }

      settle(ok(buildSuccessResult(
        ctx.workspaceRoot,
        streamText(stdoutChunks),
        streamText(stderrChunks),
        exitCode,
        Date.now() - startedAt,
        droppedBytes,
      )));
    });

    child.on("error", (cause) => {
      if (adopted) {
        try {
          appendFileSync(adopted.logPath, `\nERROR: ${errorText(cause)}\n`, "utf8");
        } catch {
          // 同上。
        }
        return;
      }
      settle(err(appError("BASH_SPAWN_FAILED", errorText(cause), cause)));
    });

    const budgetSeconds = Math.max(1, Math.round(budgetMs / 1000));
    timer = setTimeout(() => {
      if (settled) return;

      const seedStdout = truncateMiddle(streamText(stdoutChunks), BASH_SEED_OUTPUT_CHARS);
      const seedStderr = truncateMiddle(streamText(stderrChunks), BASH_SEED_OUTPUT_CHARS);

      let entry: BackgroundShell;
      try {
        entry = createBackgroundShell(
          ctx.workspaceRoot,
          command,
          seedStdout,
          seedStderr,
          startedAt,
        );
      } catch (cause) {
        killProcessTree(child, BASH_TIMEOUT_KILL_SIGNAL);
        settle(ok<ToolResult>({
          content: [{
            type: "text",
            text:
              `ERROR: Command did not finish within ${budgetSeconds}s and could not be moved ` +
              `to the background: ${errorText(cause)}. The process was killed.`,
          }],
          meta: { timedOut: true, killed: true },
        }));
        return;
      }

      adopted = entry;
      const text = [
        `ERROR: Command did not finish within ${budgetSeconds}s and was moved to the background ` +
          `as shell '${entry.id}'.`,
        `It is still running; log: ${entry.logPath}`,
        "Read the log with read_file(tail_lines=200). await_event is not implemented yet.",
        "",
        "PARTIAL STDOUT:",
        seedStdout,
        "",
        "PARTIAL STDERR:",
        seedStderr,
      ].join("\n");

      settle(ok<ToolResult>({
        content: [{ type: "text", text }],
        meta: {
          background: true,
          shellId: entry.id,
          logPath: entry.logPath,
          timedOut: true,
        },
      }));
    }, budgetMs);
  });
}

export const BASH_TOOL: ToolDefinition<BashInput> = {
  name: "bash",
  permission: PermissionMode.Reversible,
  description:
    "Run a shell command in the workspace root and return its stdout, stderr and exit code. " +
    "Commands run through the detected shell (Git Bash when available on Windows, otherwise " +
    "PowerShell; bash/sh on POSIX). The call returns as soon as the command exits; 600 seconds " +
    "is a deadline, not a fixed wait. If the command is still running at the deadline it is moved " +
    "to the background (NOT killed), and the result contains a shell id and the absolute log path; " +
    "read that log with read_file(tail_lines=200). await_event is not implemented yet.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: {
        type: "string",
        description: "Shell command to execute in the workspace root.",
      },
    },
  },
  execute: executeBash,
};
