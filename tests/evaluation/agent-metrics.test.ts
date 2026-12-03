// Agent 级指标：步数、时长、token 消耗、工具成功率、失败恢复率、预算违约。
// 数据来自 evaluation/tasks 下的任务与轨迹，通过 AgentSUT 接口回放；
// 换成真实 agent 后同一套断言口径可以直接复用（只需换一个 SUT 实现）。
import { beforeAll, describe, expect, it } from "vitest";

import {
  checkMax,
  checkMin,
  checkEqual,
  writeSuiteReport,
  type Gate,
} from "./harness/report.js";
import { createReplayEvaluation, type AgentEvaluation } from "./harness/agent-cases.js";
import { loadBudgets } from "./harness/budgets.js";
import { flattenAgentMetrics } from "./harness/metrics.js";
import { ReplayAgentSUT, loadTasks } from "./harness/sut.js";

let evaluation: AgentEvaluation;

beforeAll(async () => {
  evaluation = await createReplayEvaluation();
});

describe("agent 指标", () => {
  it("每个任务的步数与结果符合任务定义", () => {
    expect(
      evaluation.tasks.map((task) => ({ id: task.taskId, steps: task.steps, outcome: task.outcome })),
    ).toEqual([
      { id: "read-file-window", steps: 2, outcome: "success" },
      { id: "apply-single-patch", steps: 3, outcome: "success" },
      { id: "compact-and-recall", steps: 5, outcome: "success" },
      { id: "parallel-dispatch", steps: 8, outcome: "success" },
      { id: "find-symbol-usage", steps: 3, outcome: "success" },
      { id: "recover-from-tool-error", steps: 3, outcome: "success" },
    ]);
  });

  it("汇总指标与轨迹数据一致", () => {
    const metrics = evaluation.metrics;
    expect(metrics.taskCount).toBe(6);
    expect(metrics.successRate).toBe(1);

    expect(metrics.steps.count).toBe(6);
    expect(metrics.steps.min).toBe(2);
    expect(metrics.steps.max).toBe(8);
    expect(metrics.steps.mean).toBe(4);
    expect(metrics.steps.median).toBe(3);
    expect(metrics.steps.p95).toBeCloseTo(7.25, 6);

    expect(metrics.totalDurationMs).toBe(16300);
    expect(metrics.avgDurationMs).toBeCloseTo(16300 / 6, 6);

    expect(metrics.totalBilledTokens).toBe(23760);
    expect(metrics.avgTokensPerTask).toBe(3960);
    expect(metrics.cacheHitRate).toBeCloseTo(16100 / 37700, 6);

    expect(metrics.toolCallCount).toBe(24);
    expect(metrics.toolSuccessRate).toBeCloseTo(22 / 24, 6);
    expect(metrics.recoveryRate).toBe(1);
    expect(metrics.budgetViolations).toEqual([]);
  });

  it("指标全部落在工程预算内", () => {
    const budgets = loadBudgets();
    const metrics = evaluation.metrics;

    const gates: Gate[] = [
      checkMin("toolSuccessRate", metrics.toolSuccessRate, budgets.toolSuccessRateMin),
      checkMin("recoveryRate", metrics.recoveryRate, budgets.recoveryRateMin),
      checkMax("avgSteps", metrics.steps.mean, budgets.avgStepsMax),
      checkMax("p95Steps", metrics.steps.p95, budgets.p95StepsMax),
      checkMax("avgDurationMs", metrics.avgDurationMs, budgets.avgDurationMsMax),
      checkMax("avgTokensPerTask", metrics.avgTokensPerTask, budgets.avgTokensPerTaskMax),
      checkMin("cacheHitRate", metrics.cacheHitRate, budgets.cacheHitRateMin),
      checkEqual("budgetViolations", metrics.budgetViolations, []),
    ];

    writeSuiteReport("agent-metrics", {
      title: "Agent 指标（replay SUT）",
      metrics: flattenAgentMetrics(metrics),
      gates,
    });

    expect(gates.filter((gate) => !gate.ok)).toEqual([]);
  });

  it("SUT 契约：缺失轨迹时明确报错，而不是静默返回空结果", async () => {
    const sut = new ReplayAgentSUT(new Map());
    await expect(sut.run(loadTasks()[0])).rejects.toThrow("Missing trajectory for task 'read-file-window'");
  });
});
