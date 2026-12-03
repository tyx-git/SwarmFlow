// 端到端脚本化代理：真实 dispatcher + 真实上下文日志 + 真实文件/进程副作用。
// 与 agent-metrics（回放轨迹）互补：这里测的是执行链路本身，步数/耗时/消耗全部来自真实运行。
import { beforeAll, describe, expect, it } from "vitest";

import { loadBudgets } from "./harness/budgets.js";
import { flattenAgentMetrics } from "./harness/metrics.js";
import { loadLoopTasks, runLoopSuite, type LoopSuiteOutcome } from "./harness/agent-loop.js";
import { checkMax, checkMin, writeSuiteReport } from "./harness/report.js";
import { isShellAvailable } from "./harness/tool-cases.js";

const budgets = loadBudgets();
const tasks = loadLoopTasks();

describe.skipIf(!isShellAvailable())("端到端脚本化代理", () => {
  let suite: LoopSuiteOutcome;

  beforeAll(async () => {
    suite = await runLoopSuite(tasks);
  }, 120_000);

  it("按计划逐步执行，产物与每步状态符合任务定义", () => {
    expect(suite.tasks.map((outcome) => outcome.taskId)).toEqual([
      "apply-patch-then-verify",
      "recover-from-missing-file",
      "inspect-and-move-file",
      "search-compressed-history",
    ]);
    expect(suite.tasks.map((outcome) => outcome.failureReasons)).toEqual([[], [], [], []]);

    const [patchThenVerify, recover, moveFile, search] = suite.tasks;
    expect(patchThenVerify.steps.map((step) => step.tool)).toEqual(["apply_patch", "read_file", "bash"]);
    expect(patchThenVerify.steps.map((step) => step.status)).toEqual(["success", "success", "success"]);
    expect(patchThenVerify.fileContents).toEqual({ "notes/hello.txt": "hello\n" });
    expect(patchThenVerify.steps.at(-1)?.content).toContain("done");

    expect(recover.steps.map((step) => step.status)).toEqual(["error", "success", "success", "success"]);
    expect(recover.steps[0]?.content).toContain("missing.txt");
    expect(recover.fileContents).toEqual({ "recovered.txt": "recovered\n" });
    expect(recover.metrics.recoveredFailures).toBe(1);
    expect(recover.steps.at(-1)?.content).toContain("recovered");

    // 改名是「一个补丁两处副作用」：旧路径必须消失、新路径必须拿到新内容
    expect(moveFile.fileContents).toEqual({ "b.txt": null, "renamed.txt": "ALPHA\nbeta\n" });
    expect(moveFile.steps.at(-1)?.content).toContain("ALPHA");

    // 压缩历史检索：命中的是归档摘要而不是当前上下文
    expect(search.steps.at(-1)?.content).toContain("sum-001");
    expect(search.steps.at(-1)?.content).toContain("Found 2 matches");
  });

  it("真实事件流能投影成合法的 provider 消息，且日志规模可对账", () => {
    for (const outcome of suite.tasks) {
      const rounds = outcome.steps.length;
      expect(outcome.projectionRoles.slice(0, 2)).toEqual(["system", "user"]);
      // 每轮一个 assistant(tool_calls) + 一个 tool_result
      expect(outcome.projectionRoles.slice(2)).toEqual(Array.from({ length: rounds }, () => ["assistant", "tool_result"]).flat());
      // 每轮写三条：tool_call / tool_result / token_update
      expect(outcome.logEntryCount).toBe(2 + rounds * 3);
    }
  });

  it("真实耗时与估算消耗都落在预算内，指标门禁全绿", () => {
    const { metrics } = suite;
    expect(metrics.taskCount).toBe(4);
    expect(metrics.successRate).toBe(1);
    expect(metrics.steps).toMatchObject({ count: 4, min: 2, max: 4, mean: 3, median: 3 });
    expect(metrics.steps.p95).toBeCloseTo(3.85, 6);
    expect(metrics.toolCallCount).toBe(12);
    expect(metrics.toolSuccessRate).toBeCloseTo(11 / 12, 6);
    expect(metrics.recoveryRate).toBe(1);
    expect(metrics.budgetViolations).toEqual([]);
    expect(metrics.totalBilledTokens).toBeGreaterThan(0);
    // 真实执行必然消耗时间（文件 IO + 两次 shell 进程启动）
    expect(metrics.avgDurationMs).toBeGreaterThan(0);

    const gates = [
      checkMin("任务成功率", metrics.successRate, budgets.orchestrationSuccessRateMin),
      checkMin("工具调用成功率", metrics.toolSuccessRate, budgets.toolSuccessRateMin),
      checkMin("失败恢复率", metrics.recoveryRate, budgets.recoveryRateMin),
      checkMax("平均步数", metrics.steps.mean, budgets.avgStepsMax),
      checkMax("P95 步数", metrics.steps.p95, budgets.p95StepsMax),
      checkMax("平均耗时(ms)", metrics.avgDurationMs, budgets.loopAvgDurationMsMax),
      checkMax("平均消耗", metrics.avgTokensPerTask, budgets.avgTokensPerTaskMax),
    ];
    for (const gate of gates) expect(gate.ok, `${gate.name}: ${gate.detail}`).toBe(true);

    writeSuiteReport("agent-loop", {
      title: "端到端脚本化代理",
      metrics: flattenAgentMetrics(metrics),
      gates,
    });
  });
});
