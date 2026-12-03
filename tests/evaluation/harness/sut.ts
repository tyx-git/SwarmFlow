// Agent 级评测的被测系统接口（SUT）。
// 当前实现是回放：读 evaluation/tasks/trajectories/*.json 里的真实调用序列，
// 因此可以在没有模型凭据的情况下稳定复现「步数 / 耗时 / 消耗 / 恢复率」等指标；
// 未来接入真实 agent loop 时，只要另写一个 AgentSUT 实现，数据集与指标不用改。
import type { AgentMetrics } from "./metrics.js";
import { readJsonFile } from "./dataset.js";

export interface TaskBudget {
  maxSteps: number;
  maxDurationMs: number;
  maxTokens: number;
}

export interface EvalTask {
  id: string;
  title: string;
  prompt: string;
  budget: TaskBudget;
}

export interface AgentTokens {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface AgentStep {
  tool: string;
  toolCallId: string;
  permissionMode: string;
  arguments: unknown;
  status: "success" | "error";
  reason?: string;
  durationMs?: number;
  tokens: AgentTokens;
}

export interface AgentTrajectory {
  taskId: string;
  expectedOutcome: "success" | "failure";
  steps: AgentStep[];
}

export interface AgentTaskResult {
  taskId: string;
  outcome: "success" | "failure";
  steps: readonly AgentStep[];
}

export interface AgentSUT {
  run(task: EvalTask): Promise<AgentTaskResult>;
}

/** 回放型 SUT：把录制好的轨迹当作被测 agent 的输出。 */
export class ReplayAgentSUT implements AgentSUT {
  constructor(private readonly trajectories: ReadonlyMap<string, AgentTrajectory>) {}

  async run(task: EvalTask): Promise<AgentTaskResult> {
    const trajectory = this.trajectories.get(task.id);
    if (!trajectory) throw new Error(`Missing trajectory for task '${task.id}'`);
    return {
      taskId: task.id,
      outcome: trajectory.expectedOutcome,
      steps: trajectory.steps,
    };
  }
}

export interface AgentReplayReport {
  tasks: EvalTask[];
  results: AgentTaskResult[];
  metrics: AgentMetrics;
}

export function loadTasks(): EvalTask[] {
  return readJsonFile<{ tasks: EvalTask[] }>("tasks/tasks.json").tasks;
}

export function loadTrajectory(taskId: string): AgentTrajectory {
  return readJsonFile<AgentTrajectory>(`tasks/trajectories/${taskId}.json`);
}

export function loadTrajectories(): Map<string, AgentTrajectory> {
  const trajectories = new Map<string, AgentTrajectory>();
  for (const task of loadTasks()) {
    const trajectory = loadTrajectory(task.id);
    if (trajectory.taskId !== task.id) {
      throw new Error(`Trajectory ${trajectory.taskId} does not match task ${task.id}`);
    }
    trajectories.set(task.id, trajectory);
  }
  return trajectories;
}
