import { describe, expect, it } from "vitest";

import { DataCode } from "../../src/error/base.js";
import { executeAwaitEvent } from "../../src/tools/await_event.js";
import { registerJob, settleJob } from "../../src/tools/share/jobs.js";
import type { ToolOutcome } from "../../src/tools/share/types.js";

const ctx = { workspaceRoot: ".tmp/tests/await-event" };

function textOf(outcome: ToolOutcome): string {
  if (outcome.status === "success") {
    const block = outcome.message.content.find((item) => item.type === "text");
    return block !== undefined && block.type === "text" ? block.text : "";
  }
  return typeof outcome.message === "string" ? outcome.message : "";
}

describe("await_event", () => {
  it("returns immediately when there is nothing to wait for", async () => {
    const outcome = await executeAwaitEvent({}, ctx);

    expect(outcome.ok).toBe(true);
    expect(textOf(outcome)).toBe("No pending events.");
  });

  it("reports an unknown target instead of waiting forever", async () => {
    const outcome = await executeAwaitEvent({ target: "shell-404" }, ctx);

    expect(outcome.status).toBe("error");
    expect(outcome.code).toBe(DataCode.AwaitTargetNotFound);
    expect(textOf(outcome)).toContain("No tracked job with id 'shell-404'.");
  });

  it("waits for a running job and returns its completion", async () => {
    const job = registerJob({ id: "shell-1", kind: "shell", summary: "node work.cjs", startedAt: 1 });

    setTimeout(() => {
      settleJob("shell-1", {
        ok: true,
        content: [{ type: "text", text: "STDOUT:\nwork done" }],
        meta: { exitCode: 0 },
      });
    }, 50);

    const outcome = await executeAwaitEvent({ target: "shell-1" }, ctx);

    expect(outcome.ok).toBe(true);
    if (outcome.status !== "success") throw new Error("unreachable");
    expect(outcome.message.content).toEqual([{ type: "text", text: "STDOUT:\nwork done" }]);
    expect(outcome.message.meta).toMatchObject({ exitCode: 0 });
    expect(job.running).toBe(false);
  });

  it("delivers a failed completion with the job's own code", async () => {
    registerJob({ id: "shell-2", kind: "shell", summary: "node fail.cjs", startedAt: 1 });
    settleJob("shell-2", {
      ok: false,
      code: DataCode.BashNonzeroExit,
      content: [{ type: "text", text: "Exit Code: 4" }],
      meta: { exitCode: 4 },
    });

    const outcome = await executeAwaitEvent({ target: "shell-2" }, ctx);

    expect(outcome.status).toBe("error");
    expect(outcome.code).toBe(DataCode.BashNonzeroExit);
    if (outcome.status !== "error") throw new Error("unreachable");
    expect(typeof outcome.message).toBe("object");
  });

  it("consumes a completion only once", async () => {
    registerJob({ id: "shell-3", kind: "shell", summary: "node once.cjs", startedAt: 1 });
    settleJob("shell-3", {
      ok: true,
      content: [{ type: "text", text: "done" }],
    });

    const first = await executeAwaitEvent({ target: "shell-3" }, ctx);
    expect(first.ok).toBe(true);

    const second = await executeAwaitEvent({ target: "shell-3" }, ctx);
    expect(second.status).toBe("error");
    expect(second.code).toBe(DataCode.AwaitTargetNotFound);
  });

  it("without a target collects the oldest finished job", async () => {
    registerJob({ id: "shell-4", kind: "shell", summary: "node a.cjs", startedAt: 1 });
    settleJob("shell-4", {
      ok: true,
      content: [{ type: "text", text: "from-shell-4" }],
    });

    const outcome = await executeAwaitEvent({}, ctx);

    expect(outcome.ok).toBe(true);
    expect(textOf(outcome)).toBe("from-shell-4");
  });
});