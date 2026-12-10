// 工具调用契约评测：数据集里的每个用例都对应一条真实的工程需求，
// 断言只落到「模型/上层能观测到的结构、定位信息与正文」，不看实现措辞。
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readJsonFile, readJsonLines } from "./harness/dataset.js";
import { computeToolMetrics } from "./harness/metrics.js";
import { checkEqual, checkMin, writeSuiteReport } from "./harness/report.js";
import {
  caseSteps,
  expectedOutcomeFields,
  expectableOutcome,
  matchesExpectation,
  runDispatchCases,
  runnableCases,
  type DispatchCase,
  type DispatchOutcome,
} from "./harness/tool-cases.js";
import { createWorkspace, removeWorkspace, seedFixtureFiles } from "./harness/workspace.js";

const TOOL_ACCURACY_MIN = readJsonFile<{ toolAccuracyMin: number }>("budgets.json").toolAccuracyMin;

const cases = readJsonLines<DispatchCase>("tools/dispatch-cases.jsonl");
const runnable = runnableCases(cases);
const skipped = cases.length - runnable.length;
const outcomes: DispatchOutcome[] = [];
const matchedIds = new Set<string>();

let workspaceRoot = "";

beforeAll(() => {
  workspaceRoot = createWorkspace("tool-dispatch");
  seedFixtureFiles(workspaceRoot);
});

afterAll(() => {
  removeWorkspace(workspaceRoot);
});

describe("工具调用数据集", () => {
  it("用例 id 唯一，且目标工具都在注册表内", () => {
    const ids = cases.map((testCase) => testCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  for (const testCase of runnable) {
    it(`${testCase.id}`, async () => {
      const steps = caseSteps(testCase);
      const stepOutcomes = await runDispatchCases([testCase], { workspaceRoot });
      outcomes.push(...stepOutcomes);

      // 多步用例每一步都算一个可观测结果：全部命中才算这个用例匹配，
      // 任何一步偏离都会把 id 挡在 matchedIds 外，进而拉低 accuracy。
      for (const [stepIndex, step] of steps.entries()) {
        const outcome = stepOutcomes[stepIndex];
        const label = steps.length === 1 ? testCase.id : `${testCase.id}#${stepIndex}`;
        expect(expectableOutcome(outcome, step.expect), label).toEqual(
          expectedOutcomeFields(step.expect),
        );
        expect(matchesExpectation(outcome, step.expect), label).toBe(true);
      }
      matchedIds.add(testCase.id);
    });
  }
});

describe("工具调用指标", () => {
  it("非法调用全部被识别，参数修复全部命中，且没有误修", () => {
    const metrics = computeToolMetrics({ cases, outcomes, matchedIds, skipped });

    expect(metrics.accuracy).toBeGreaterThanOrEqual(TOOL_ACCURACY_MIN);
    expect(metrics.invalidDetected).toBe(metrics.invalidCases);
    expect(metrics.repairMatched).toBe(metrics.repairCases);
    expect(metrics.falseRepairCount).toBe(0);
    expect(metrics.skipped).toBe(skipped);

    writeSuiteReport("tool-dispatch", {
      title: "工具调用契约",
      metrics: {
        用例总数: metrics.total,
        跳过: metrics.skipped,
        调用准确率: metrics.accuracy,
        非法调用检出率: metrics.invalidDetectionRate,
        参数修复召回率: metrics.repairRecall,
        成功用例占比: metrics.toolSuccessRate,
        误修数量: metrics.falseRepairCount,
      },
      gates: [
        checkMin("调用准确率", metrics.accuracy, TOOL_ACCURACY_MIN),
        checkEqual("非法调用检出", metrics.invalidDetected, metrics.invalidCases),
        checkEqual("参数修复命中", metrics.repairMatched, metrics.repairCases),
        checkEqual("误修数量", metrics.falseRepairCount, 0),
      ],
    });
  });
});
