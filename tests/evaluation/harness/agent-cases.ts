// 从 agent 轨迹算出工程上关心的指标，并给出预算违约清单。
import { billedTokens, computeAgentMetrics, type AgentMetrics, type AgentTaskMetrics } from "./metrics.js";
import {
  loadTasks,
  loadTrajectories,
  ReplayAgentSUT,
  type AgentSUT,
  type EvalTask,
  type AgentTaskResult,
} from "./sut.js";

export interface TaskEvaluation extends AgentTaskMetrics {
  task: EvalTask;
}

export function evaluateTaskResult(task: EvalTask, result: AgentTaskResult): TaskEvaluation {
  const steps = result.steps;
  const durationMs = steps.reduce((total, step) => total + (step.durationMs ?? 0), 0);
  const inputTokens = steps.reduce((total, step) => total + step.tokens.input, 0);
  const outputTokens = steps.reduce((total, step) => total + step.tokens.output, 0);
  const cacheReadTokens = steps.reduce((total, step) => total + (step.tokens.cacheRead ?? 0), 0);
  const cacheWriteTokens = steps.reduce((total, step) => total + (step.tokens.cacheWrite ?? 0), 0);
  const failedSteps = steps.filter((step) => step.status === "error").length;
  const recoveredFailures = steps.filter(
    (step, index) => step.status === "error" && steps[index + 1]?.status === "success",
  ).length;
  const billed = billedTokens({ inputTokens, outputTokens, cacheWriteTokens });

  const budgetViolations: string[] = [];
  if (steps.length > task.budget.maxSteps) budgetViolations.push(`steps:${steps.length}>${task.budget.maxSteps}`);
  if (durationMs > task.budget.maxDurationMs) {
    budgetViolations.push(`duration:${durationMs}>${task.budget.maxDurationMs}`);
  }
  if (billed > task.budget.maxTokens) budgetViolations.push(`tokens:${billed}>${task.budget.maxTokens}`);

  return {
    task,
    taskId: task.id,
    outcome: result.outcome,
    steps: steps.length,
    durationMs,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    failedSteps,
    recoveredFailures,
    budgetViolations,
  };
}

export interface AgentEvaluation {
  tasks: TaskEvaluation[];
  metrics: AgentMetrics;
}

/** 通过 SUT 跑一遍任务集，返回逐任务明细与汇总指标。 */
export async function evaluateAgentTasks(sut: AgentSUT): Promise<AgentEvaluation> {
  const tasks = loadTasks();
  const evaluations: TaskEvaluation[] = [];
  for (const task of tasks) {
    const result = await sut.run(task);
    if (result.taskId !== task.id) {
      throw new Error(`SUT returned result for '${result.taskId}' while running '${task.id}'`);
    }
    evaluations.push(evaluateTaskResult(task, result));
  }
  return { tasks: evaluations, metrics: computeAgentMetrics(evaluations) };
}

export function createReplayEvaluation(): Promise<AgentEvaluation> {
  return evaluateAgentTasks(new ReplayAgentSUT(loadTrajectories()));
}

export { loadTasks, loadTrajectories };
