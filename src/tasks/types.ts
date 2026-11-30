/** 任务清单的数据结构、落盘格式与续跑阈值。 */

import { TASKS_FILENAME } from "../env.js";

/** 任务文件名（位于会话工件目录下）。 */
export { TASKS_FILENAME as TASK_STORE_FILENAME } from "../env.js";

/** 落盘格式版本，供未来迁移使用。 */
export const TASK_STORE_VERSION = 1;

/** 任务状态。`deleted` 只作为 update 的输入，不会出现在存储里。 */
export type TaskStatus = "pending" | "in_progress" | "completed";

/**
 * 子代理续跑提示 —— 启动对账的产物，写在父任务 metadata 里。
 * 它是**建议**：真正是否续跑由主 agent 调用 `task_resume` 决定。
 */
export interface TaskResumeHint {
  /** 上次执行该任务的子代理 id。 */
  childId: string;
  toolCalls: number;
  tokensIn: number;
  /** 阈值与规则的判定结果。 */
  resumable: boolean;
  /** 判定原因（见 reconcile.ts 的 ResumeReason）。 */
  reason: string;
}

export interface Task {
  id: string;
  subject: string;
  description: string;
  /** 计划执行此节点的角色 ID。 */
  role?: string;
  status: TaskStatus;
  /** 进行中时展示的持续态文案（例如「正在运行测试」）。 */
  activeForm?: string;
  /** 执行者（子代理 id）。 */
  owner?: string;
  metadata: Record<string, unknown>;
  /** 本任务阻塞的任务 id。 */
  blocks: string[];
  /** 阻塞本任务的任务 id。 */
  blockedBy: string[];
  createdAt: number;
  updatedAt: number;
}

/** 磁盘格式。 */
export interface TaskStoreData {
  version: number;
  sessionId: string;
  nextId: number;
  updatedAt: string;
  tasks: Task[];
}

export interface TaskUpdateFields {
  status?: TaskStatus | "deleted";
  subject?: string;
  description?: string;
  role?: string;
  activeForm?: string;
  owner?: string;
  /** 浅合并；值为 `null` 时删除该键。 */
  metadata?: Record<string, unknown>;
  /** 本任务阻塞的任务 id。 */
  addBlocks?: string[];
  /** 阻塞本任务的任务 id。 */
  addBlockedBy?: string[];
}

export interface TaskUpdateResult {
  task?: Task;
  changedFields: string[];
  warnings: string[];
  /** 有值表示内存已变更但落盘失败。 */
  saveError?: string;
}

export interface TaskMutationResult {
  saveError?: string;
}

import { RESUME_MAX_ATTEMPTS, RESUME_MIN_TOOL_CALLS, RESUME_MIN_TOKENS_IN } from "../env.js";

export { RESUME_MAX_ATTEMPTS, RESUME_MIN_TOOL_CALLS, RESUME_MIN_TOKENS_IN } from "../env.js";
