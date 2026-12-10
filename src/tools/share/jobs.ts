// 后台作业登记表：生产者（bash 的后台模式，将来还有子 agent）登记作业，
// 等待方（await_event）阻塞到作业结算，然后取走结果。
// 只在本进程内有效：进程重启后登记表清空，日志文件仍留在磁盘上。

import type { DataCode } from "../../error/base.js";
import type { ToolContentBlock } from "./types.js";

// 作业种类：shell = 后台命令；agent 预留给子 agent（现在还没有生产者）。
export type JobKind = "shell";

export type JobCompletion =
  | { ok: true; content: ToolContentBlock[]; meta?: Record<string, unknown> }
  | {
      ok: false;
      code: DataCode;
      content: ToolContentBlock[];
      meta?: Record<string, unknown>;
    };

export interface JobInit {
  id: string;
  kind: JobKind;
  summary: string;
  startedAt: number;
  pid?: number;
  logPath?: string;
}

export interface Job extends JobInit {
  running: boolean;
  completion?: JobCompletion;
}

// 已结算但还没被取走的作业最多保留 8 个，避免登记表无限增长。
const MAX_UNDELIVERED = 8;

const jobs = new Map<string, Job>();
const waiters = new Map<string, () => void>();

export function registerJob(init: JobInit): Job {
  const job: Job = { ...init, running: true };
  jobs.set(job.id, job);
  return job;
}

export function settleJob(id: string, completion: JobCompletion): void {
  const job = jobs.get(id);
  if (job === undefined) return;

  job.running = false;
  job.completion = completion;

  const waiter = waiters.get(id);
  if (waiter !== undefined) {
    waiters.delete(id);
    waiter();
  }
  pruneUndelivered();
}

export function findJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function listJobs(): Job[] {
  return [...jobs.values()];
}

export function runningJob(kind?: JobKind): Job | undefined {
  for (const job of jobs.values()) {
    if (job.running && (kind === undefined || job.kind === kind)) return job;
  }
  return undefined;
}

// 无 target 的 await_event 等这个：优先还在跑的作业，其次是已结算但还没取走的。
export function nextPendingJob(kind?: JobKind): Job | undefined {
  const running = runningJob(kind);
  if (running !== undefined) return running;

  for (const job of jobs.values()) {
    if (job.completion !== undefined && (kind === undefined || job.kind === kind)) return job;
  }
  return undefined;
}

// 结算是幂等的：已经结束的作业直接返回，不再登记等待者。
export function awaitJob(job: Job): Promise<void> {
  if (!job.running) return Promise.resolve();
  return new Promise((resolve) => {
    waiters.set(job.id, resolve);
  });
}

// 取走结果：每个作业的结果只能被消费一次。
export function takeCompletion(job: Job): JobCompletion | undefined {
  const completion = job.completion;
  jobs.delete(job.id);
  return completion;
}

// 只裁剪已经结算的作业；还在跑的一律保留，否则等待方会失去目标。
function pruneUndelivered(): void {
  const undelivered = [...jobs.values()].filter((job) => job.completion !== undefined);
  for (const job of undelivered.slice(0, Math.max(0, undelivered.length - MAX_UNDELIVERED))) {
    jobs.delete(job.id);
  }
}