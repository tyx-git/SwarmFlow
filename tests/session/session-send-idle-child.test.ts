/**
 * Characterization tests for parent→child message delivery (review B2).
 *
 * The idle/archived delivery paths must go through the standard delivery
 * entry point so the child turn keeps the drain invariant.
 */

import { describe, expect, it } from "vitest";

import { ToolErrorCode } from "../../src/providers/response.js";
import {
  ScriptedProvider,
  makeScriptedAgentObject,
  makeScriptedSession,
  waitFor,
  type SessionHarness,
} from "../helpers/session-harness.js";
import { toolFailure, toolSuccess } from "../helpers/tool-result.js";

interface ChildSetup {
  h: SessionHarness;
  childProvider: ScriptedProvider;
  handle: any;
}

function makeParentWithChild(): ChildSetup {
  const h = makeScriptedSession({
    rounds: [{ text: "noted" }],
  });
  const childProvider = new ScriptedProvider();
  childProvider.rounds = [{ text: "child done" }];
  const childAgent = makeScriptedAgentObject(childProvider, { name: "w1" });
  const handle = h.internals._instantiateChildSession("w1", "tpl", "persistent", childAgent);
  h.internals._childSessions.set("w1", handle);
  return { h, childProvider, handle };
}

describe("send to child sessions", () => {
  it("child sessions receive await_event and kill_shell, but not bash_output", () => {
    // Worker 的 sync bash 超时会产生自己的后台 shell：必须能等待和终止，
    // 读取日志则统一走 read_file（bash_output 已全局移除）。
    // 这里验证真实子 Session 的最终工具集，而不只是 capability 常量。
    const { h, handle } = makeParentWithChild();
    try {
      const names = (handle.session.primaryAgent.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toContain("await_event");
      expect(names).toContain("kill_shell");
      expect(names).not.toContain("bash_output");
      expect(names).not.toContain("bash_background");
    } finally {
      h.dispose();
    }
  });

  it("send to a running child queues via the standard delivery path (locked)", async () => {
    const { h, childProvider, handle } = makeParentWithChild();
    try {
      handle.lifecycle = "running";

      const result = await h.internals._execSend({ to: "w1", content: "hello child" });

      expect(toolSuccess(result)).toContain("Message sent");
      // The standard delivery path populates the bookkeeping fields the
      // drain invariant requires, and the child's own turn consumes the
      // message without crashing.
      await waitFor(() => childProvider.sawUserText("hello child"));
      await (handle.session as { waitForTurnComplete: () => Promise<void> }).waitForTurnComplete();
      await h.session.waitForTurnComplete();
    } finally {
      h.dispose();
    }
  });

  // P1.5 — B2: idle 投递绕过标准入口，子代理 turn 立即崩溃。
  it("send to an idle persistent child starts a turn that completes", async () => {
    const { h, childProvider, handle } = makeParentWithChild();
    try {
      handle.lifecycle = "idle";

      const result = await h.internals._execSend({ to: "w1", content: "hello idle child" });
      expect(toolSuccess(result)).toContain("sent");

      if (handle.settlePromise) await handle.settlePromise;

      expect(handle.lastOutcome).toBe("completed");
      expect(childProvider.sawUserText("hello idle child")).toBe(true);
      // #4: 投递的 wake 语义原样保留，auto-resume 不得在显式 turn 之后再起一回合。
      expect(childProvider.callCount).toBe(1);
      expect((handle.session as { _inbox: unknown[] })._inbox).toHaveLength(0);

      const agentResult = h.session.log.find((e) => e.type === "agent_result");
      expect(String(agentResult?.content ?? "")).toContain("completed");
    } finally {
      h.dispose();
    }
  });

  // P1.5 — B2: 运行时 archived 的 persistent child 复活路径同样绕过标准入口。
  it("send to a runtime-archived persistent child revives it and completes", async () => {
    const { h, childProvider, handle } = makeParentWithChild();
    try {
      handle.lifecycle = "archived";

      const result = await h.internals._execSend({ to: "w1", content: "hello archived child" });
      expect(toolSuccess(result)).toContain("revived");

      if (handle.settlePromise) await handle.settlePromise;

      expect(handle.lastOutcome).toBe("completed");
      expect(childProvider.sawUserText("hello archived child")).toBe(true);
      // #4: 复活后同样是显式 turn，auto-resume 不能补第二个回合。
      expect(childProvider.callCount).toBe(1);
      expect((handle.session as { _inbox: unknown[] })._inbox).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  // #1: 压缩期投递被拒时必须报告 rejection，不能返回成功。
  it("send to a compacting child reports the rejection instead of success", async () => {
    const { h, childProvider, handle } = makeParentWithChild();
    try {
      handle.lifecycle = "running";
      (handle.session as { _compactInProgress: boolean })._compactInProgress = true;

      const result = await h.internals._execSend({ to: "w1", content: "hello compacting child" });

      const message = toolFailure(result, ToolErrorCode.CommandDenied);
      expect(message).toContain("Message not delivered to 'w1'");
      expect(message).toContain("compacting its context");
      expect(childProvider.sawUserText("hello compacting child")).toBe(false);
    } finally {
      h.dispose();
    }
  });

  // 被拒的投递不能起 turn，也不能改写子会话的结算状态。
  it("a rejected send leaves an idle child untouched", async () => {
    const { h, childProvider, handle } = makeParentWithChild();
    try {
      handle.lifecycle = "idle";
      handle.lastOutcome = "completed";
      (handle.session as { _compactInProgress: boolean })._compactInProgress = true;

      const result = await h.internals._execSend({ to: "w1", content: "hello idle compacting child" });

      const message = toolFailure(result, ToolErrorCode.CommandDenied);
      expect(message).toContain("Message not delivered to 'w1'");
      expect(handle.lifecycle).toBe("idle");
      expect(handle.lastOutcome).toBe("completed");
      expect(childProvider.sawUserText("hello idle compacting child")).toBe(false);
    } finally {
      h.dispose();
    }
  });
});
