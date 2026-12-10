import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { executeBash, type BashInput } from "../../src/tools/bash.js";
import { executeAwaitEvent } from "../../src/tools/await_event.js";
import { DataCode, isToolsSuccess } from "../../src/error/base.js";
import type { ToolOutcome, ToolResult } from "../../src/tools/share/types.js";

const roots: string[] = [];

function makeWorkspace(): string {
  const root = resolve(".tmp", "tests", "bash", randomUUID());
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}

function writeScript(root: string, name: string, source: string): void {
  writeFileSync(join(root, name), source, "utf8");
}

function resultOf(outcome: ToolOutcome): ToolResult {
  if (!isToolsSuccess<ToolResult>(outcome)) {
    throw new Error(`expected ok result, got ${String(outcome.code)}`);
  }
  return outcome.message;
}

// 失败载荷可能是 string（调度器统一渲染）或工具自己渲染好的 ToolResult。
function failureOf(outcome: ToolOutcome): { code: DataCode | undefined; result: ToolResult } {
  if (outcome.status === "success") throw new Error("expected a failure outcome");
  if (typeof outcome.message === "string") {
    throw new Error(`expected a result payload, got text: ${outcome.message}`);
  }
  return { code: outcome.code, result: outcome.message };
}

function textOfResult(result: ToolResult): string {
  const block = result.content.find((item) => item.type === "text");
  if (!block || block.type !== "text") throw new Error("result has no text block");
  return block.text;
}

function textOf(outcome: ToolOutcome): string {
  return textOfResult(resultOf(outcome));
}

// 失败的两种载荷都要能读：string 说明或工具渲染好的结果。
function messageOf(outcome: ToolOutcome): string {
  if (outcome.status === "success") return textOfResult(outcome.message);
  return typeof outcome.message === "string"
    ? outcome.message
    : textOfResult(outcome.message);
}

async function waitForLog(path: string, needle: string, timeoutMs = 6000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let content = "";
  while (Date.now() < deadline) {
    try {
      content = readFileSync(path, "utf8");
    } catch {
      content = "";
    }
    if (content.includes(needle)) return content;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return content;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("executeBash — foreground result", () => {
  it("returns stdout, exit code and meta for a successful command", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "ok.cjs", "console.log('hello from node');\n");

    const outcome = await executeBash({ command: "node ok.cjs" } as BashInput, { workspaceRoot });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("unreachable");
    const text = textOf(outcome);
    expect(text.startsWith("STDOUT:\nhello from node")).toBe(true);
    expect(text).toContain("Exit Code: 0");
    expect(resultOf(outcome).meta).toMatchObject({ exitCode: 0 });
  });

  it("captures stderr separately", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "err.cjs", "console.error('boom-stderr');\n");

    const outcome = await executeBash({ command: "node err.cjs" }, { workspaceRoot });
    const text = textOf(outcome);
    expect(text).toContain("STDERR:\nboom-stderr");
    expect(text).toContain("Exit Code: 0");
  });

  it("fails the tool outcome when the command exits non-zero", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "exit.cjs", "console.log('before-exit');\nprocess.exit(3);\n");

    const outcome = await executeBash({ command: "node exit.cjs" }, { workspaceRoot });
    const { code, result } = failureOf(outcome);
    expect(code).toBe(DataCode.BashNonzeroExit);
    const text = textOfResult(result);
    expect(text.startsWith("Error: Command exited with code 3")).toBe(true);
    expect(text).toContain("before-exit");
    expect(text).toContain("Exit Code: 3");
    expect(result.meta).toMatchObject({ exitCode: 3 });
  });

  it("returns as soon as the command exits", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "fast.cjs", "console.log('done');\n");

    const startedAt = Date.now();
    await executeBash({ command: "node fast.cjs" }, { workspaceRoot });
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });

  it("runs the command in the workspace root", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "pwd.cjs", "console.log(process.cwd());\n");

    const outcome = await executeBash({ command: "node pwd.cjs" }, { workspaceRoot });
    const printed = textOf(outcome).split("\n")[1].trim();
    expect(printed.toLowerCase()).toBe(workspaceRoot.toLowerCase());
  });
});

describe("executeBash — truncation and spill", () => {
  it("truncates oversized output and saves the full text to a spill file", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "big.cjs", "process.stdout.write('x'.repeat(220000));\n");

    const outcome = await executeBash({ command: "node big.cjs" }, { workspaceRoot });
    const text = textOf(outcome);
    expect(text).toContain("... [truncated");
    expect(text).toContain("Full untruncated output saved to:");

    if (!outcome.ok) throw new Error("unreachable");
    const spillPath = resultOf(outcome).meta?.["spillPath"];
    expect(typeof spillPath).toBe("string");
    const saved = readFileSync(spillPath as string, "utf8");
    expect(saved.length).toBeGreaterThan(200000);
  });

  it("does not spill small output", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "small.cjs", "console.log('tiny');\n");

    const outcome = await executeBash({ command: "node small.cjs" }, { workspaceRoot });
    if (!outcome.ok) throw new Error("unreachable");
    expect(resultOf(outcome).meta?.["spillPath"]).toBeUndefined();
  });
});

describe("executeBash — foreground deadline", () => {
  it("kills a command that misses the deadline and fails with BashTimedOut", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(
      workspaceRoot,
      "slow.cjs",
      "process.stdout.write('early-output\\n');\n" +
        "setTimeout(() => { console.log('finished-late'); }, 5000);\n",
    );

    const { code, result } = failureOf(
      await executeBash({ command: "node slow.cjs" }, { workspaceRoot }, { foregroundMs: 700 }),
    );

    expect(code).toBe(DataCode.BashTimedOut);
    const text = textOfResult(result);
    expect(text).toContain("Error: Command did not finish within 1s and was killed.");
    expect(text).toContain("early-output");
    expect(text).not.toContain("finished-late");
  });

  it("runs concurrent commands independently", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "one.cjs", "console.log('one');\n");
    writeScript(workspaceRoot, "two.cjs", "console.log('two');\n");

    const [first, second] = await Promise.all([
      executeBash({ command: "node one.cjs" }, { workspaceRoot }),
      executeBash({ command: "node two.cjs" }, { workspaceRoot }),
    ]);

    expect(textOf(first)).toContain("STDOUT:\none");
    expect(textOf(second)).toContain("STDOUT:\ntwo");
  });
});

describe("executeBash — background mode", () => {
  it("returns immediately with the shell id, log path and stop command", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(
      workspaceRoot,
      "slow.cjs",
      "setTimeout(() => { console.log('finished-late'); process.exit(0); }, 400);\n",
    );

    const outcome = await executeBash(
      { command: "node slow.cjs", background: true },
      { workspaceRoot },
    );

    expect(outcome.ok).toBe(true);
    const result = resultOf(outcome);
    const text = textOfResult(result);
    const shellId = result.meta?.["shellId"];
    const logPath = result.meta?.["logPath"];

    expect(shellId).toMatch(/^shell-\d+$/);
    expect(result.meta?.["background"]).toBe(true);
    expect(typeof logPath).toBe("string");
    expect((logPath as string).startsWith(workspaceRoot)).toBe(true);
    expect(logPath as string).toContain(".swarmflow");
    expect(text).toContain(`Started background shell '${String(shellId)}'.`);
    expect(text).toContain("To stop it, run: ");
    expect(text).toContain("It is killed automatically after 10800s.");

    // 结果由 await_event 取回：日志里留下命令头部，退出码写在末尾。
    const awaited = await executeAwaitEvent({ target: String(shellId) }, { workspaceRoot });
    expect(awaited.ok).toBe(true);
    const awaitedText = textOfResult(resultOf(awaited));
    expect(awaitedText).toContain("STDOUT:\nfinished-late");
    expect(awaitedText).toContain("Exit Code: 0");

    const log = await waitForLog(logPath as string, "Exit Code: 0");
    expect(log).toContain("command: node slow.cjs");
  });

  it("refuses a second background command while one is running", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(
      workspaceRoot,
      "slow.cjs",
      "setTimeout(() => { console.log('done-first'); process.exit(0); }, 600);\n",
    );

    const first = await executeBash(
      { command: "node slow.cjs", background: true },
      { workspaceRoot },
    );
    expect(first.ok).toBe(true);
    const shellId = resultOf(first).meta?.["shellId"];

    const busy = await executeBash(
      { command: "node slow.cjs", background: true },
      { workspaceRoot },
    );
    expect(busy.status).toBe("error");
    expect(busy.code).toBe(DataCode.BashShellBusy);
    expect(messageOf(busy)).toContain("is still running");

    const awaited = await executeAwaitEvent({ target: String(shellId) }, { workspaceRoot });
    expect(awaited.ok).toBe(true);
  });

  it("collects a background command that exits non-zero as a failure", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(
      workspaceRoot,
      "late-fail.cjs",
      "setTimeout(() => { console.log('late-fail'); process.exit(4); }, 300);\n",
    );

    const started = await executeBash(
      { command: "node late-fail.cjs", background: true },
      { workspaceRoot },
    );
    expect(started.ok).toBe(true);
    const shellId = String(resultOf(started).meta?.["shellId"]);

    const { code, result } = failureOf(
      await executeAwaitEvent({ target: shellId }, { workspaceRoot }),
    );
    expect(code).toBe(DataCode.BashNonzeroExit);
    expect(textOfResult(result)).toContain("Exit Code: 4");
    expect(result.meta).toMatchObject({ exitCode: 4 });
  });
});
