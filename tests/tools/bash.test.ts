import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { executeBash, type BashInput } from "../../src/tools/bash.js";
import type { ToolOutcome } from "../../src/tools/share/types.js";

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

function textOf(outcome: ToolOutcome): string {
  if (!outcome.ok) {
    throw new Error(`expected ok result, got ${outcome.error.code}: ${outcome.error.message}`);
  }
  const block = outcome.value.content.find((item) => item.type === "text");
  if (!block || block.type !== "text") throw new Error("result has no text block");
  return block.text;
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
    expect(text).toContain("EXIT CODE: 0");
    expect(outcome.value.meta).toMatchObject({ exitCode: 0 });
  });

  it("captures stderr separately", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "err.cjs", "console.error('boom-stderr');\n");

    const outcome = await executeBash({ command: "node err.cjs" }, { workspaceRoot });
    const text = textOf(outcome);
    expect(text).toContain("STDERR:\nboom-stderr");
    expect(text).toContain("EXIT CODE: 0");
  });

  it("reports a non-zero exit code without failing the tool outcome", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "exit.cjs", "console.log('before-exit');\nprocess.exit(3);\n");

    const outcome = await executeBash({ command: "node exit.cjs" }, { workspaceRoot });
    expect(outcome.ok).toBe(true);
    const text = textOf(outcome);
    expect(text.startsWith("ERROR: Command exited with code 3")).toBe(true);
    expect(text).toContain("before-exit");
    expect(text).toContain("EXIT CODE: 3");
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

  it("rejects an empty command", async () => {
    const outcome = await executeBash({ command: "   " } as BashInput, { workspaceRoot: "." });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.error.code).toBe("BASH_INVALID_ARGUMENT");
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
    const spillPath = outcome.value.meta?.["spillPath"];
    expect(typeof spillPath).toBe("string");
    const saved = readFileSync(spillPath as string, "utf8");
    expect(saved.length).toBeGreaterThan(200000);
  });

  it("does not spill small output", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(workspaceRoot, "small.cjs", "console.log('tiny');\n");

    const outcome = await executeBash({ command: "node small.cjs" }, { workspaceRoot });
    if (!outcome.ok) throw new Error("unreachable");
    expect(outcome.value.meta?.["spillPath"]).toBeUndefined();
  });
});

describe("executeBash — background hand-off", () => {
  it("moves a command that misses the deadline to the background", async () => {
    const workspaceRoot = makeWorkspace();
    writeScript(
      workspaceRoot,
      "slow.cjs",
      "process.stdout.write('early-output\\n');\n" +
        "setTimeout(() => { console.log('finished-late'); process.exit(0); }, 2500);\n",
    );

    const outcome = await executeBash(
      { command: "node slow.cjs" },
      { workspaceRoot },
      1000,
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("unreachable");
    const text = textOf(outcome);
    expect(text).toContain("was moved to the background as shell");
    expect(text).toContain("PARTIAL STDOUT:\nearly-output");
    expect(outcome.value.meta?.["background"]).toBe(true);

    const shellId = outcome.value.meta?.["shellId"];
    expect(typeof shellId).toBe("string");
    const logPath = outcome.value.meta?.["logPath"];
    expect(typeof logPath).toBe("string");
    expect((logPath as string).startsWith(workspaceRoot)).toBe(true);
    expect(logPath as string).toContain(".swarmflow");
    expect(shellId).toMatch(/^shell-\d+$/);

    const log = await waitForLog(logPath as string, "EXIT CODE: 0");
    expect(log).toContain("finished-late");
    expect(log).toContain("command: node slow.cjs");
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
