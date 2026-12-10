// 上下文压缩评测：真实跑 CompactFlow，检查「什么时候压缩 / 提交顺序 / 失败零副作用 /
// 折叠后信息损失」这些工程上必须成立的约束。
import { describe, expect, it } from "vitest";

import { readJsonFile } from "./harness/dataset.js";
import { expectable, loadCompactCases, runCompactCase } from "./harness/context-cases.js";
import { checkMax, writeSuiteReport } from "./harness/report.js";

const COMPRESSION_RATIO_MAX = readJsonFile<{ compressionRatioMax: number }>("budgets.json").compressionRatioMax;

const cases = loadCompactCases();

describe("上下文压缩数据集", () => {
  for (const testCase of cases) {
    it(`${testCase.id}`, async () => {
      const outcome = await runCompactCase(testCase);
      expect(expectable(outcome, testCase.expect), testCase.id).toEqual(testCase.expect);
    });
  }
});

describe("上下文压缩指标", () => {
  it("失败路径零副作用，提交路径压缩比在预算内", async () => {
    const outcomes = [];
    for (const testCase of cases) outcomes.push({ testCase, outcome: await runCompactCase(testCase) });

    const failed = outcomes.filter(({ testCase }) => testCase.expect.status === "failed");
    const committed = outcomes.filter(({ outcome }) => outcome.statuses.includes("committed"));

    for (const { testCase, outcome } of failed) {
      // 提交点写失败发生在归档之后：归档文件按设计留在磁盘上（下一次提交复用同名文件），
      // 但日志与内存必须零痕迹。
      const archivesCount = testCase.allowArchiveResidue === true ? 1 : 0;
      expect({ id: testCase.id, recordsCount: outcome.recordsCount, archivesCount: outcome.archivesCount }).toEqual({
        id: testCase.id,
        recordsCount: 0,
        archivesCount,
      });
      expect(outcome.logUnchanged, testCase.id).toBe(true);
    }

    // 压缩比只统计「长会话」用例：几轮闲聊折叠后摘要比原文更长是正常的
    // （continuation 有最小长度要求），把它算进去会让指标失去意义。
    const measured = committed.filter(({ testCase }) => testCase.measuresCompression === true);
    const ratios = measured.map(({ outcome }) => {
      const archived = outcome.archivedTokens || 1;
      return (outcome.postTokens ?? 0) / archived;
    });
    const compressionRatio = ratios.reduce((total, value) => total + value, 0) / (ratios.length || 1);

    expect(failed.length).toBeGreaterThan(0);
    expect(committed.length).toBeGreaterThan(0);
    expect(measured.length).toBeGreaterThan(0);
    expect(compressionRatio).toBeLessThanOrEqual(COMPRESSION_RATIO_MAX);

    writeSuiteReport("context-compact", {
      title: "上下文压缩",
      metrics: {
        用例数: outcomes.length,
        提交次数: committed.length,
        失败次数: failed.length,
        平均压缩比: compressionRatio,
      },
      gates: [
        checkMax("平均压缩比", compressionRatio, COMPRESSION_RATIO_MAX),
        checkMax("失败路径副作用记录数", Math.max(...failed.map((item) => item.outcome.recordsCount), 0), 0),
        checkMax(
          "失败路径副作用归档数",
          Math.max(
            ...failed
              .filter(({ testCase }) => testCase.allowArchiveResidue !== true)
              .map((item) => item.outcome.archivesCount),
            0,
          ),
          0,
        ),
      ],
    });
  });
});
