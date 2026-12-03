import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { JsonlContextLog, JsonlContextStore, createSystemPrompt, createTokenUpdate, createToolCall, createToolResult, createUserMessage, defaultTokenEstimator, projectToApiMessages, type SearchDocument } from "../../../src/context/index.js";
import { PermissionMode } from "../../../src/env.js";
import { TOOL_DEFINITIONS } from "../../../src/tools/regtools.js";
import { createToolDispatcher } from "../../../src/tools/tooldispatch.js";
import { readJsonFile } from "./dataset.js";
import { createWorkspace, readWorkspaceFile, removeWorkspace, seedFixtureFiles } from "./workspace.js";
import { computeAgentMetrics, type AgentMetrics, type AgentTaskMetrics } from "./metrics.js";
import type { TaskBudget } from "./sut.js";

export const LOOP_SYSTEM_PROMPT = "You are SwarmFlow, a coding agent. Use the available tools to complete the task.";

export interface LoopStep {
  tool: string;
  arguments: unknown;
  payload?: string;
}

export interface LoopExpectation {
  // null 表示该文件必须不存在（被删除或改名走）。
  files?: Record<string, string | null>;
  stepStatuses?: ("success" | "error")[];
  lastContentIncludes?: string[];
}

export interface LoopTask {
  id: string;
  title: string;
  prompt: string;
  budget: TaskBudget;
  // search_context 的检索源：端到端任务里由 session 注入，这里用静态文档模拟。
  documents?: SearchDocument[];
  plan: LoopStep[];
  expect: LoopExpectation;
}

export interface LoopStepRecord {
  index: number;
  tool: string;
  toolCallId: string;
  status: "success" | "error";
  durationMs: number;
  content: string;
}

export interface LoopTaskOutcome {
  taskId: string;
  outcome: "success" | "failure";
  steps: LoopStepRecord[];
  metrics: AgentTaskMetrics;
  failureReasons: string[];
  fileContents: Record<string, string | null>;
  logEntryCount: number;
  projectionRoles: string[];
}

export function loadLoopTasks(): LoopTask[] {
  const document = readJsonFile<{ tasks: LoopTask[] }>("tasks/loop-tasks.json");
  return document.tasks;
}

function renderContent(content: readonly { type: string; text?: string; mediaType?: string }[]): string {
  return content
    .map((block) => (block.type === "text" ? (block.text ?? "") : `[image ${block.mediaType ?? "unknown"}]`))
    .join("\n");
}

/**
 * 跑一个脚本化任务：每轮写 tool_call → 真实 dispatch → 写 tool_result → 按上下文估算写 token_update，
 * 最后用 enforceToolCallProtocol 投影一次，确认对话流对 provider 合法。
 */
export async function runLoopTask(task: LoopTask): Promise<LoopTaskOutcome> {
  const workspaceRoot = createWorkspace(`agent-loop-${task.id}`);
  seedFixtureFiles(workspaceRoot);

  try {
    const log = new JsonlContextLog(new JsonlContextStore(join(workspaceRoot, ".context")));
    log.appendMany([
      createSystemPrompt(log.ids.next("system_prompt"), LOOP_SYSTEM_PROMPT),
      createUserMessage(log.ids.next("user_message"), 1, task.prompt),
    ]);

    const dispatcher = createToolDispatcher({
      definitions: TOOL_DEFINITIONS,
      permissionMode: PermissionMode.Reversible,
      getContext: () => ({
        workspaceRoot,
        searchContext: task.documents
          ? { search: async (_query: string, limit: number) => task.documents!.slice(0, limit) }
          : undefined,
      }),
    });

    const steps: LoopStepRecord[] = [];
    let inputTokens = 0;
    let outputTokens = 0;

    for (const [index, step] of task.plan.entries()) {
      const turn = index + 1;
      const toolCallId = `loop-${task.id}-${turn}`;

      log.appendMany([
        createToolCall(log.ids.next("tool_call"), turn, 1, { id: toolCallId, name: step.tool, arguments: step.arguments }),
      ]);

      const startedAt = performance.now();
      const result = await dispatcher.dispatch({
        tool: step.tool,
        toolCallId,
        arguments: step.arguments,
        payload: step.payload,
      });
      const durationMs = performance.now() - startedAt;
      const content = renderContent(result.content);

      log.appendMany([
        createToolResult(log.ids.next("tool_result"), turn, 1, {
          toolCallId,
          toolName: step.tool,
          content,
          isError: result.status !== "success",
        }),
      ]);

      const roundInput = defaultTokenEstimator.estimateMessages(
        projectToApiMessages(log.entries, { systemPrompt: LOOP_SYSTEM_PROMPT }).messages,
      );
      const roundOutput = defaultTokenEstimator.countText(content);
      inputTokens += roundInput;
      outputTokens += roundOutput;
      log.appendMany([
        createTokenUpdate(log.ids.next("token_update"), turn, {
          inputTokens: roundInput,
          outputTokens: roundOutput,
          source: "estimate",
        }),
      ]);

      steps.push({
        index,
        tool: step.tool,
        toolCallId,
        status: result.status === "success" ? "success" : "error",
        durationMs,
        content,
      });
    }

    await log.flush();

    const projection = projectToApiMessages(log.entries, {
      systemPrompt: LOOP_SYSTEM_PROMPT,
      enforceToolCallProtocol: true,
    });

    const failureReasons: string[] = [];
    const fileContents: Record<string, string | null> = {};
    for (const [name, expected] of Object.entries(task.expect.files ?? {})) {
      const actual = readWorkspaceFile(workspaceRoot, name);
      fileContents[name] = actual;
      if (actual !== expected) failureReasons.push(`file ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
    if (task.expect.stepStatuses) {
      const actual = steps.map((step) => step.status);
      if (JSON.stringify(actual) !== JSON.stringify(task.expect.stepStatuses)) {
        failureReasons.push(`statuses: expected ${JSON.stringify(task.expect.stepStatuses)}, got ${JSON.stringify(actual)}`);
      }
    }
    if (task.expect.lastContentIncludes) {
      const last = steps.at(-1)?.content ?? "";
      for (const fragment of task.expect.lastContentIncludes) {
        if (!last.includes(fragment)) failureReasons.push(`last content misses ${JSON.stringify(fragment)}`);
      }
    }

    const failedSteps = steps.filter((step) => step.status === "error").length;
    const recoveredFailures = steps.filter(
      (step, index) => step.status === "error" && steps[index + 1]?.status === "success",
    ).length;
    const durationMs = steps.reduce((total, step) => total + step.durationMs, 0);
    const billed = inputTokens + outputTokens;
    const budgetViolations: string[] = [];
    if (steps.length > task.budget.maxSteps) budgetViolations.push(`steps:${steps.length}>${task.budget.maxSteps}`);
    if (durationMs > task.budget.maxDurationMs) budgetViolations.push(`duration:${Math.round(durationMs)}>${task.budget.maxDurationMs}`);
    if (billed > task.budget.maxTokens) budgetViolations.push(`tokens:${billed}>${task.budget.maxTokens}`);

    return {
      taskId: task.id,
      outcome: failureReasons.length === 0 ? "success" : "failure",
      steps,
      metrics: {
        taskId: task.id,
        outcome: failureReasons.length === 0 ? "success" : "failure",
        steps: steps.length,
        durationMs,
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        failedSteps,
        recoveredFailures,
        budgetViolations,
      },
      failureReasons,
      fileContents,
      logEntryCount: log.entries.length,
      projectionRoles: projection.messages.map((message) => String(message.role)),
    };
  } finally {
    removeWorkspace(workspaceRoot);
  }
}

export interface LoopSuiteOutcome {
  tasks: LoopTaskOutcome[];
  metrics: AgentMetrics;
}

export async function runLoopSuite(tasks: readonly LoopTask[]): Promise<LoopSuiteOutcome> {
  const outcomes: LoopTaskOutcome[] = [];
  for (const task of tasks) outcomes.push(await runLoopTask(task));
  return { tasks: outcomes, metrics: computeAgentMetrics(outcomes.map((outcome) => outcome.metrics)) };
}
