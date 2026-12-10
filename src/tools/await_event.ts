/**
 * await_event：等待一个已登记的后台作业结束，并把它的结果交回来。
 *
 * - 无 target：等当前还在跑的作业；没有在跑的，就取最早一个已结算但还没取走的结果。
 * - 有 target：只等这个 id；不存在就报 AwaitTargetNotFound，避免模型干等。
 * - 每个作业的结果只能被消费一次，取走后就从登记表里消失。
 *
 * 现在只有 bash 的后台模式会登记作业；子 agent 之类的事件以后接同一张登记表。
 */

import { appError, DataCode, err, failure, ok } from "../error/base.js";
import { awaitJob, findJob, nextPendingJob, takeCompletion, type Job } from "./share/jobs.js";
import type { ToolContext, ToolOutcome, ToolResult } from "./share/types.js";

export interface AwaitEventInput {
  target?: string;
}

export async function executeAwaitEvent(
  input: AwaitEventInput,
  _ctx: ToolContext,
): Promise<ToolOutcome> {
  const target = input.target?.trim();

  if (target === undefined || target === "") {
    const pending = nextPendingJob();
    if (pending === undefined) {
      return ok<ToolResult>({ content: [{ type: "text", text: "No pending events." }] });
    }
    return await collect(pending);
  }

  const job = findJob(target);
  if (job === undefined) {
    return err(appError(DataCode.AwaitTargetNotFound, `No tracked job with id '${target}'.`));
  }
  return await collect(job);
}

async function collect(job: Job): Promise<ToolOutcome> {
  await awaitJob(job);
  const completion = takeCompletion(job);
  if (completion === undefined) {
    // 作业在等待期间被裁剪掉（登记表只保留最近若干个已结算作业）。
    return ok<ToolResult>({
      content: [{ type: "text", text: `Job '${job.id}' is no longer tracked.` }],
    });
  }

  const result: ToolResult = {
    content: completion.content,
    ...(completion.meta !== undefined ? { meta: completion.meta } : {}),
  };
  return completion.ok ? ok(result) : err(failure(result, completion.code));
}