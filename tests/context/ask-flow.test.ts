import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { askPendingError, isAskPendingError, toPendingAskUi, type AgentQuestion } from "../../src/session/ask.js";
import { ErrorCode } from "../../src/lib/errors.js";
import { createEphemeralLogState } from "../../src/context/ephemeral-log.js";
import { Session } from "../../src/session/session.js";
import { LogIdAllocator } from "../../src/context/entry/id-allocator.js";
import { createToolCall } from "../../src/context/entry/factories.js";
import { SessionLog } from "../../src/session/log.js";
import { SessionStore } from "../../src/storage/session-store.js";
import { saveLog } from "../helpers/log-fixture.js";
import { createLogSessionMeta } from "../../src/storage/session-meta.js";
import { asyncRunToolLoop } from "../../src/tools/loop/run.js";
import { HookRuntime } from "../../src/hooks/dispatcher.js";
import { BaseProvider } from "../../src/providers/base.js";
import { ProviderResponse, Usage } from "../../src/providers/response.js";
import type { ToolCall } from "../../src/providers/types.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSessionLike(projectRoot: string): any {
  const s = Object.create(Session.prototype) as any;
  s.primaryAgent = { name: "Primary", modelConfig: { supportsMultimodal: false } };
  s._progress = undefined;
  s._turnCount = 1;
  s._activeAsk = null;
  s._askHistory = [];
  s._pendingTurnState = null;
  s._projectRoot = projectRoot;
  s._createdAt = new Date().toISOString();
  s._compactCount = 0;
  s._usedContextIds = new Set<string>();
  s._thinkingLevel = "default";
  s._currentMasterPlan = undefined;
  s._currentPhasePlan = undefined;
  s._turnInFlight = null;
  s._inbox = [];
  s._activeAgents = new Map();
  s._recentSessionEvents = [];
  s._logStore = new SessionLog();
  s._agentState = "idle";
  s._currentTurnSignal = null;
  s.hookRuntime = new HookRuntime();
  s.onSaveRequest = undefined;
  s._ensureMcp = vi.fn(async () => {});
  s._emitAskRequestedProgress = vi.fn();
  s._emitAskResolvedProgress = vi.fn();
  return s;
}

describe("ask owner", () => {
  function makeQuestionAsk(id: string): AgentQuestion {
    return {
      id,
      kind: "agent_question",
      createdAt: new Date().toISOString(),
      source: { agentId: "Primary" },
      summary: `question ${id}`,
      payload: {
        questions: [{ question: `pick ${id}`, options: [{ label: "A", kind: "normal" }, { label: "B", kind: "normal" }] }],
        toolCallId: `call-${id}`,
      },
      options: ["A", "B"],
    };
  }

  /** 根冒泡子 ask 时必须把归属改写成 child，否则根分不清代子审批与中止自己的轮次。 */
  function makeHostWithChild(childId: string, template: string): { host: any; root: string } {
    const root = makeTempDir("swarmflow-ask-owner-");
    const s = makeSessionLike(root);
    // _childSessions 在 Session 上是只读访问器（转发给句柄表），
    // 原型替身只能 defineProperty 覆盖。
    Object.defineProperty(s, "_childSessions", {
      configurable: true,
      value: new Map([[childId, {
        id: childId,
        template,
        session: { getPendingAsk: () => toPendingAskUi(makeQuestionAsk("child-ask")) },
      }]]),
    });
    return { host: s, root };
  }

  it("stamps own asks with self owner", () => {
    const own = toPendingAskUi(makeQuestionAsk("own-ask"));
    expect(own?.owner).toEqual({ kind: "self" });
  });

  it("re-stamps bubbled child asks with child owner and handle id", () => {
    const { host, root } = makeHostWithChild("worker-1", "scout");
    try {
      const bubbled = (Session.prototype as any).getPendingAsk.call(host);
      expect(bubbled).toMatchObject({
        id: "child-ask",
        owner: { kind: "child", agentId: "worker-1", agentName: "scout" },
      });
      // 子会话自己看到的仍是 self：改写只发生在冒泡那一层。
      const ownView = host._childSessions.get("worker-1").session.getPendingAsk();
      expect(ownView.owner).toEqual({ kind: "self" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers own ask over a bubbled child ask when both are pending", () => {
    const { host, root } = makeHostWithChild("worker-1", "scout");
    try {
      host._activeAsk = makeQuestionAsk("own-ask");
      const shown = (Session.prototype as any).getPendingAsk.call(host);
      expect(shown).toMatchObject({ id: "own-ask", owner: { kind: "self" } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("P3 ask behavior", () => {
  it("creates agent_question asks and requires resolveAgentQuestionAsk", () => {
    const root = makeTempDir("swarmflow-p3-agent-question-");
    try {
      const s = makeSessionLike(root);
      const execAsk = (Session.prototype as any)._execAsk;

      let thrown: unknown;
      expect(() => {
        try {
          execAsk.call(s, {
            questions: [
              {
                question: "Pick one",
                options: [{ label: "A" }, { label: "B" }],
              },
            ],
          });
        } catch (err) {
          thrown = err;
          throw err;
        }
      }
      ).toThrow();

      if (!isAskPendingError(thrown)) throw new Error("expected ask pending error");
      const pending = thrown.details;
      expect(pending.ask?.kind).toBe("agent_question");
      expect(s._activeAsk).toBeNull();
      s._activeAsk = pending.ask;
      s._activeAsk.payload.toolCallId = "ask-tool-1";
      s._activeAsk.roundIndex = 3;
      s._log.push(createToolCall(
        "tc-ask-001",
        1,
        3,
        "ask",
        { id: "ask-tool-1", name: "ask", arguments: { questions: [] } },
        { toolCallId: "ask-tool-1", toolName: "ask", agentName: "Primary", contextId: "ask-ctx-1" },
      ));

      Session.prototype.resolveAgentQuestionAsk.call(s, pending.askId, {
        answers: [
          {
            questionIndex: 0,
            selectedOptionIndex: 1,
            answerText: "B",
          },
        ],
      });
      expect(s._activeAsk).toBeNull();
      expect(s._pendingTurnState).toEqual({ stage: "activation" });
      const resolution = s._log.find((e: any) => e.type === "ask_resolution");
      const toolResult = s._log.find((e: any) => e.type === "tool_result");
      expect(resolution).toBeTruthy();
      expect(toolResult).toBeTruthy();
      expect(toolResult.roundIndex).toBe(3);
      expect(toolResult.meta.toolCallId).toBe("ask-tool-1");
      expect(toolResult.meta.contextId).toBe("ask-ctx-1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports explicit external @file attachments without session permission rules", async () => {
    const projectRoot = makeTempDir("swarmflow-p3-attach-proj-");
    const externalDir = makeTempDir("swarmflow-p3-attach-ext-");
    try {
      const attachedFile = join(externalDir, "attached.txt");
      writeFileSync(attachedFile, "hello from external attachment\n", "utf-8");

      const s = makeSessionLike(projectRoot);
      const processAttach = (Session.prototype as any)._processFileAttachments;
      const out = await processAttach.call(s, `Inspect @${attachedFile}`);

      expect(typeof out).toBe("string");
      expect(String(out)).toContain("hello from external attachment");
      expect((s as any)._sessionPermissionRules).toBeUndefined();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(externalDir, { recursive: true, force: true });
    }
  });
});

describe("P3 pending turn helpers", () => {
  it("resumes pre_user_input by re-entering turn with saved user input", async () => {
    const root = makeTempDir("swarmflow-p3-resume-pre-");
    try {
      const s = makeSessionLike(root);
      s._pendingTurnState = { stage: "pre_user_input", userInput: "hello" };
      s._turnInner = vi.fn(async () => "ok");
      const out = await (Session.prototype as any).resumePendingTurn.call(s);
      expect(out).toBe("ok");
      expect(s._turnInner).toHaveBeenCalledWith("hello", undefined);
      expect(s._pendingTurnState).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resumes activation by calling the activation loop helper", async () => {
    const root = makeTempDir("swarmflow-p3-resume-act-");
    try {
      const s = makeSessionLike(root);
      s._pendingTurnState = { stage: "activation" };
      s._runTurnActivationLoop = vi.fn(async () => "continued");
      const out = await (Session.prototype as any).resumePendingTurn.call(s, { signal: undefined });
      expect(out).toBe("continued");
      expect(s._runTurnActivationLoop).toHaveBeenCalled();
      expect(s._pendingTurnState).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("P3 tool-loop ask propagation", () => {
  it("propagates AskPendingError from beforeToolExecute instead of converting it to tool error", async () => {
    class FakeProvider extends BaseProvider {
      async sendMessage(
        _messages: any[],
        _tools?: any[],
        options?: {
          onToolCallClosed?: (call: ToolCall) => void;
        },
      ): Promise<ProviderResponse> {
        options?.onToolCallClosed?.({
          id: "t1",
          name: "bash",
          rawArguments: "{\"command\":\"echo hi\",\"timeout\":30}",
          arguments: { command: "echo hi", timeout: 30 },
          parseError: null,
        });
        return new ProviderResponse({
          usage: new Usage(1, 1),
        });
      }
    }

    const runtime = createEphemeralLogState([]);
    await expect(asyncRunToolLoop({
      provider: new FakeProvider(),
      getMessages: runtime.getMessages,
      appendEntry: runtime.appendEntry,
      allocId: runtime.allocId,
      turnIndex: 0,
      toolExecutors: { bash: () => "OK" },
      maxRounds: 1,
      beforeToolExecute: () => {
        throw askPendingError("ask-1");
      },
    })).rejects.toMatchObject({ code: ErrorCode.AskPending });
  });

  it("returns suspendedAsk when beforeToolExecute throws AskPendingError with ask payload", async () => {
    class FakeProvider extends BaseProvider {
      async sendMessage(
        _messages: any[],
        _tools?: any[],
        options?: {
          onToolCallClosed?: (call: ToolCall) => void;
        },
      ): Promise<ProviderResponse> {
        options?.onToolCallClosed?.({
          id: "t1",
          name: "ask",
          rawArguments: "{\"questions\":[{\"question\":\"Proceed?\",\"options\":[{\"label\":\"Yes\"}]}]}",
          arguments: {
            questions: [
              {
                question: "Proceed?",
                options: [{ label: "Yes" }],
              },
            ],
          },
          parseError: null,
        });
        return new ProviderResponse({
          usage: new Usage(1, 1),
        });
      }
    }

    const runtime = createEphemeralLogState([]);
    const ask = {
      id: "ask-1",
      kind: "agent_question" as const,
      createdAt: new Date().toISOString(),
      source: { agentId: "Primary", toolName: "ask" },
      summary: "Agent asking: Proceed?",
      payload: {
        questions: [
          {
            question: "Proceed?",
            options: [{ label: "Yes" }],
          },
        ],
        toolCallId: "",
      },
      options: [],
    };

    const result = await asyncRunToolLoop({
      provider: new FakeProvider(),
      getMessages: runtime.getMessages,
      appendEntry: runtime.appendEntry,
      allocId: runtime.allocId,
      turnIndex: 0,
      toolExecutors: { ask: () => "OK" },
      maxRounds: 1,
      beforeToolExecute: () => {
        throw askPendingError(ask);
      },
    });

    expect(result.suspendedAsk).toEqual({
      ask: {
        ...ask,
        payload: {
          ...ask.payload,
          toolCallId: "t1",
        },
        roundIndex: 0,
      },
      toolCallId: "t1",
      roundIndex: 0,
    });
    expect(result.text).toBe("");
  });

  it("stops retry flow immediately when aborted before a retryable error is handled", async () => {
    let startedResolve: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let releaseProvider: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });

    class DelayedRetryableProvider extends BaseProvider {
      async sendMessage(): Promise<ProviderResponse> {
        startedResolve?.();
        await gate;
        const err = Object.assign(new Error("Too Many Requests"), { status: 429 });
        throw err;
      }
    }

    const ac = new AbortController();
    const runtime = createEphemeralLogState([]);
    const retryAttempts: number[] = [];
    const runPromise = asyncRunToolLoop({
      provider: new DelayedRetryableProvider(),
      getMessages: runtime.getMessages,
      appendEntry: runtime.appendEntry,
      allocId: runtime.allocId,
      turnIndex: 0,
      toolExecutors: {},
      maxRounds: 1,
      signal: ac.signal,
      onRetryAttempt: (attempt) => {
        retryAttempts.push(attempt);
      },
    });

    await started;
    ac.abort();
    releaseProvider?.();

    await expect(runPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(retryAttempts).toEqual([]);
  });
});

describe("P3 log-native session listing", () => {
  it("formats log.jsonl UTC timestamps into local time for session listing", () => {
    const baseDir = makeTempDir("swarmflow-p3-store-list-local-");
    const projectPath = makeTempDir("swarmflow-p3-project-list-local-");
    try {
      const store = new SessionStore({ baseDir, projectPath });
      const sessionDir = store.createSession();
      saveLog(sessionDir, createLogSessionMeta({
        sessionId: "legacy",
        createdAt: "2026-02-21T16:00:00Z",
        updatedAt: "2026-02-21T16:00:00Z",
        projectPath,
        modelConfigName: "test",
        summary: "legacy",
        turnCount: 1,
      }), []);

      const sessions = store.listSessions();
      expect(sessions.length).toBeGreaterThan(0);
      expect(sessions[0].created).not.toBe("2026-02-21T16:00:00Z");
      expect(sessions[0].created).toMatch(/[+-]\d{2}:\d{2}$/);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(projectPath, { recursive: true, force: true });
    }
  });
});
