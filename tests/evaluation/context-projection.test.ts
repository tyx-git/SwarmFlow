// 投影评测：日志 → provider 消息的纯函数投影必须满足协议与缓存前缀约束。
import { describe, expect, it } from "vitest";

import { expectable, loadProjectionCases, runProjectionCase } from "./harness/context-cases.js";
import { checkEqual, writeSuiteReport } from "./harness/report.js";

const cases = loadProjectionCases();

describe("投影数据集", () => {
  for (const testCase of cases) {
    it(`${testCase.id}`, () => {
      const outcome = runProjectionCase(testCase);
      expect(expectable(outcome, testCase.expect), testCase.id).toEqual(testCase.expect);
    });
  }
});

describe("投影不变量", () => {
  it("system 置首、稳定前缀不越界、ephemeral tail 只影响尾部", () => {
    const successes = cases
      .map((testCase) => ({ testCase, outcome: runProjectionCase(testCase) }))
      .filter(({ outcome }) => outcome.errorCode === null);

    expect(successes.length).toBe(cases.length - 1);

    for (const { testCase, outcome } of successes) {
      expect(outcome.roles[0], testCase.id).toBe("system");
      expect(outcome.stablePrefixEnd, testCase.id).toBeLessThan(outcome.messageCount);
      const tail = testCase.options?.ephemeralTail;
      if (tail !== undefined) {
        expect(outcome.lastContent, testCase.id).toBe(tail);
        expect(outcome.roles.at(-1), testCase.id).toBe("user");
      }
    }

    writeSuiteReport("context-projection", {
      title: "上下文投影",
      metrics: {
        用例数: cases.length,
        成功投影: successes.length,
        异常路径: cases.length - successes.length,
      },
      gates: [
        checkEqual("system 置首", successes.every(({ outcome }) => outcome.roles[0] === "system"), true),
        checkEqual(
          "稳定前缀不越界",
          successes.every(({ outcome }) => outcome.stablePrefixEnd < outcome.messageCount),
          true,
        ),
      ],
    });
  });
});
