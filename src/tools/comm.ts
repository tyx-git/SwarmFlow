/**
 * 通信和编排工具。
 *
 * 以上下文为中心的运行时的工具定义。
 * 详细使用指导在 prompts/templates/queen/system_prompt.md 中。
 * 工具执行器在运行时由 Session 创建。
 */

import type { ToolDef } from "../providers/types.js";

export const SPAWN_TOOL: ToolDef = {
  name: "spawn",
  description:
    "Queen-only orchestration action: spawn a single sub-agent for a root task already tracked in Queen's task list. Before spawn, bind that root task with task_update by setting owner and metadata.agentId to the chosen child ID; wait for the update to succeed because the child may finish before spawn returns. Child results and unfinished local tasks are linked through metadata.agentId. Child agents cannot spawn or delegate. " +
    "Prefer a predefined template when one matches the task; use template_path only for user-managed custom templates.",
  parameters: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "Unique agent ID.",
      },
      template: {
        type: "string",
        description: "Name of a predefined agent template loaded by the runtime.",
      },
      template_path: {
        type: "string",
        description:
          "Path to a user-managed custom template directory. Relative paths resolve against the session artifacts directory.",
      },
      task: {
        type: "string",
        description: "Task description for the agent.",
      },
      mode: {
        type: "string",
        enum: ["oneshot", "persistent"],
        description: "Agent mode: 'oneshot' (single turn) or 'persistent' (stays alive, receives messages via send).",
      },
    },
    required: ["id", "task", "mode"],
  },
  summaryTemplate: "{agent} is spawning sub-agent {id}",
  tuiPolicy: { partialReveal: { completeArgs: ["id"] } },
};

export const KILL_AGENT_TOOL: ToolDef = {
  name: "kill_agent",
  description:
    "Stop one or more running sub-agents by ID. The agent stops mid-work: any file it has not yet written " +
    "stays unwritten, and its in-flight tool calls are cancelled. Its conversation stays on disk: a persistent " +
    "agent can be continued with `send`, while a one-shot agent must be re-dispatched with a new ID. " +
    "`task_resume` only applies to tasks interrupted by a session restart, not to a killed agent. " +
    "Use this when an agent is working on the wrong thing, has gone silent, or the user asks you to stop it — " +
    "not as a routine way to end an agent that is simply slow.",
  parameters: {
    type: "object",
    properties: {
      ids: {
        type: "array",
        items: { type: "string" },
        description: "IDs of the sub-agents to kill.",
      },
    },
    required: ["ids"],
  },
  summaryTemplate: "{agent} is killing sub-agents",
  tuiPolicy: { partialReveal: "closed" },
};

export const ASK_TOOL: ToolDef = {
  name: "ask",
  description:
    "Ask the user one structured question set when a concrete decision has a small number of alternatives. " +
    "Up to 4 questions per call, up to 4 options each; the user always sees a free-text field, so options are " +
    "suggestions rather than a closed set. Use it to unblock an assumption you cannot resolve from the codebase " +
    "—for example which of two APIs to target, or whether to keep a legacy path. " +
    "Do NOT use it for open-ended exploration, for questions the repository already answers, or to confirm a " +
    "plan the user already stated: ask in plain conversation instead. Confirming a finished plan is not a " +
    "question —call `present_plan` for that.",
  parameters: {
    type: "object",
    properties: {
      questions: {
        type: "array", minItems: 1, maxItems: 4,
        items: {
          type: "object",
          properties: {
            question: { type: "string" },
            options: {
              type: "array", minItems: 1, maxItems: 4,
              items: {
                type: "object",
                properties: {
                  label: { type: "string" },
                  description: { type: "string" },
                },
                required: ["label"],
              },
            },
          },
          required: ["question", "options"],
        },
      },
    },
    required: ["questions"],
  },
  summaryTemplate: "{agent} is asking the user a question",
  tuiPolicy: { partialReveal: "closed" },
};

export const PRESENT_PLAN_TOOL: ToolDef = {
  name: "present_plan",
  description:
    "Present the finished plan for confirmation. Call this tool with **no arguments** and put the plan body in " +
    "your normal assistant message text, between '*** Begin Plan' and '*** End Plan'. Do not put the plan in tool " +
    "arguments and do not wrap it in JSON. " +
    "The plan body is the whole plan the user must be able to read without scrolling back: goal, constraints, " +
    "ordered stages with the checks that close each stage, and the risks you are accepting. " +
    "The tool renders that body as the plan view and shows the confirmation options itself — do not repeat the " +
    "plan in plain text afterwards and do not list unresolved questions in the body. Any question that needs a " +
    "user decision must already be resolved with `ask`. " +
    "Use it only while plan mode is active; it is available to the root session alone.",
  parameters: { type: "object", properties: {}, required: [] },
  summaryTemplate: "{agent} is presenting the plan for confirmation",
  tuiPolicy: { partialReveal: "immediate" },
};

export const MEMORY_TOOL: ToolDef = {
  name: "memory",
  description:
    "Read or rewrite the global memory file — the agent's own long-term notes on this user's coding habits and " +
    "rules, stored at `~/.swarmflow/MEMORY.md`. Call this tool with **no arguments**. " +
    "With no message body the tool returns the current file and its absolute path; nothing is written. " +
    "To update it, put the COMPLETE new file in your normal assistant message text, between '*** Begin Memory' and " +
    "'*** End Memory'. The tool replaces the whole file, so carry over every rule you want to keep — never append. " +
    "Keep it lean: at most 40 lines, one rule per line starting with '- ', each line under 120 characters, e.g. " +
    "'- git提交信息需单行中文，无空格，精简概括'. These rules rank below the project's AGENTS.md; when they " +
    "conflict, AGENTS.md wins. " +
    "Rewrite only when the user has repeatedly stated or corrected the same preference, or a genuinely reusable " +
    "engineering habit emerged — not every session. When the user asks to 更新编码规则 / 记住这条 / 以后都这样, " +
    "that is a request to rewrite this file with `memory`, not to edit any other file. " +
    "Available to the root session alone; child agents cannot write global memory.",
  parameters: { type: "object", properties: {}, required: [] },
  summaryTemplate: "{agent} is updating global memory",
  tuiPolicy: { partialReveal: "immediate" },
};

export const CHECK_STATUS_TOOL: ToolDef = {
  name: "check_status",
  description:
    "View sub-agent status and background shell status. " +
    "Returns agent reports (working, completed, errored) and tracked shell summaries.",
  parameters: {
    type: "object",
    properties: {},
  },
  summaryTemplate: "{agent} is checking status",
  tuiPolicy: { partialReveal: "immediate" },
};

/**
 * 阻塞等待运行时事件。
 *
 * 不接受时长参数：阻塞到事件落进 inbox 为止，防卡死上限（2 小时）由
 * Session._execAwaitEvent 的保险丝兜底。历史教训：暴露 seconds 会让模型在
 * 每次超时返回后重新调用一轮 provider，导致同一份计划被反复重发。
 */
export const AWAIT_EVENT_TOOL: ToolDef = {
  name: "await_event",
  description:
    "Block until a runtime event arrives. Events: a child agent completing or failing, an incoming message, " +
    "or a tracked background shell exiting. Takes no arguments. " +
    "Returns immediately when no child agent or tracked shell is running and no message is pending. " +
    "Prefer this over repeatedly polling status when waiting for child agents or background work.",
  parameters: {
    type: "object",
    properties: {},
  },
  summaryTemplate: "{agent} is awaiting runtime events",
  tuiPolicy: { partialReveal: "immediate" },
};

export const SEND_TOOL: ToolDef = {
  name: "send",
  description:
    "Hand a message to a persistent child agent by ID and return immediately. The child handles it on its next " +
    "activation: expect a confirmation from this call, not a reply. An idle child wakes up to process the " +
    "message; a busy one receives it into its queue. A child that is compacting its context rejects the " +
    "message with an error instead of a confirmation — retry once compaction finishes. Use it to steer an " +
    "agent that is already running — spawn a new agent when there is no existing one to talk to.",
  parameters: {
    type: "object",
    properties: {
      to: {
        type: "string",
        description: "Target child agent ID.",
      },
      content: {
        type: "string",
        description: "Message content.",
      },
    },
    required: ["to", "content"],
  },
  summaryTemplate: "{agent} sent message to {to}",
  tuiPolicy: { partialReveal: { completeArgs: ["to"] } },
};
