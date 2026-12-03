// 长任务需求召回：几十轮之后被压缩多次，最初的目标与约束还能不能按需求找回来。
// 这里刻意把「系统能力」和「摘要器质量」分开测：
// - 召回（rankSearchDocuments + 含归档原条目的索引）是系统能力，必须 100%；
// - 摘要保留率取决于摘要器，忠实摘要器下必须是 100%（系统不能自己丢），有损摘要器下的损失只上报。
import { beforeAll, describe, expect, it } from "vitest";

import { loadBudgets } from "./harness/budgets.js";
import { loadRecallCase, recallSnapshot, runRecallCase, type RecallOutcome } from "./harness/recall.js";
import { checkEqual, checkMax, checkMin, writeSuiteReport, type Gate } from "./harness/report.js";

const budgets = loadBudgets();
const dataset = loadRecallCase();

let faithful: RecallOutcome;
let lossy: RecallOutcome;

beforeAll(async () => {
  faithful = await runRecallCase(dataset, "faithful");
  lossy = await runRecallCase(dataset, "lossy");
}, 60_000);

describe("长任务需求召回", () => {
  it("任务足够长且确实经历了多次压缩，形成嵌套摘要", () => {
    expect(faithful.logEntryCount).toBeGreaterThan(100);
    // 每轮都在压缩后继续干活，所以每次都能凑出新的候选区间，三次都真正提交
    expect(faithful.rounds.map((round) => round.status)).toEqual(["committed", "committed", "committed"]);
    expect(faithful.checkpointCount).toBe(3);
    expect(faithful.rounds.map((round) => round.archiveCount)).toEqual([1, 2, 3]);
    // 后一轮把前一轮的摘要再折叠一次，摘要条目数才会持续增长
    expect(faithful.rounds.map((round) => round.summaryCount)).toEqual([1, 2, 3]);
  });

  it("按需求提问时都能召回承载它的原始轮次", () => {
    expect(faithful.queries.map((query) => ({ id: query.id, matched: query.matched }))).toEqual(
      dataset.queries.map((query) => ({ id: query.id, matched: true })),
    );
    expect(faithful.recallRate).toBe(1);
    // 需求变更后必须召回最新版本（第 53 轮），旧版本（第 6 轮）不能排在前面
    const superseded = faithful.queries.find((query) => query.id === "q-perf-latest");
    expect(superseded?.topTurns[0]).toBe(53);
    expect(superseded?.hitRank).toBe(1);
  });

  it("忠实摘要下目标与约束一条都不丢，且没有二次漂移", () => {
    expect(faithful.objectiveRetention).toBe(1);
    expect(faithful.rounds.map((round) => round.missingIds)).toEqual([[], [], []]);
    expect(faithful.driftIds).toEqual([]);
  });

  it("有损摘要会丢信息，但原始条目仍能检索到（检索兜底），损失可量化", () => {
    // 有损摘要把早期需求截掉了，所以活动上下文里的保留率下降 —— 证明这个指标不是装配件
    expect(lossy.objectiveRetention).toBeLessThan(faithful.objectiveRetention);
    // 丢掉的需求会在下一轮被折叠时暴露出来（上一轮还有、这一轮没了），这正是「目标漂移」的信号
    expect(lossy.driftIds.length).toBeGreaterThan(0);
    // 但召回不受影响：归档里的原条目照样能被搜到，需求不会真的消失
    expect(lossy.recallRate).toBe(1);
  });

  it("多轮压缩后系统提示逐字节不变，归档条目可解析回原始日志", () => {
    for (const outcome of [faithful, lossy]) {
      expect(outcome.systemPromptStable).toBe(true);
      expect(outcome.archivesReachable).toBe(true);
    }
  });

  it("召回率 / 需求保留 / 需求更新识别 全部达到门禁", () => {
    const gates: Gate[] = [
      checkMin("需求召回率", faithful.recallRate, budgets.requirementRecallMin),
      checkMin("需求更新识别率", faithful.supersessionRate, budgets.supersessionAccuracyMin),
      checkMin("需求保留率(忠实摘要)", faithful.objectiveRetention, budgets.objectiveRetentionMin),
      checkMax("目标漂移条数", faithful.driftIds.length, budgets.contextDriftMax),
      checkEqual("系统提示稳定", faithful.systemPromptStable, true),
      checkEqual("归档可解析", faithful.archivesReachable, true),
    ];
    for (const gate of gates) expect(gate.ok, `${gate.name}: ${gate.detail}`).toBe(true);

    writeSuiteReport("context-recall", {
      title: "长任务需求召回",
      metrics: {
        ...recallSnapshot(faithful),
        lossyRetention: lossy.objectiveRetention,
        lossyDriftIds: lossy.driftIds.length,
        lossyRecall: lossy.recallRate,
        queries: dataset.queries.length,
        requirements: dataset.requirements.length,
      },
      gates,
    });
  });
});
