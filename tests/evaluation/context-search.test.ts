// 压缩上下文检索评测：排序规则与摘要片段必须可复现、可解释，且不把无关结果塞给模型。
import { describe, expect, it } from "vitest";

import { buildExcerpt, rankSearchDocuments, type SearchDocument } from "../../src/context/search.js";
import { readJsonFile } from "./harness/dataset.js";
import { checkEqual, writeSuiteReport } from "./harness/report.js";

interface RankingCase {
  id: string;
  requirement?: string;
  query: string;
  limit: number;
  documents: SearchDocument[];
  expect: { ids: string[] };
}

interface ExcerptCase {
  id: string;
  requirement?: string;
  text: string;
  query: string;
  maxChars: number;
  expect: {
    maxLength: number;
    includes?: string;
    startsWithEllipsis: boolean;
    endsWithEllipsis: boolean;
    equals?: string;
  };
}

const dataset = readJsonFile<{ ranking: RankingCase[]; excerpts: ExcerptCase[] }>("context/search-cases.json");

describe("检索排序数据集", () => {
  for (const testCase of dataset.ranking) {
    it(`${testCase.id}`, () => {
      const hits = rankSearchDocuments(testCase.documents, testCase.query, testCase.limit);
      expect(hits.map((hit) => hit.document.id)).toEqual(testCase.expect.ids);
    });
  }
});

describe("摘要片段数据集", () => {
  for (const testCase of dataset.excerpts) {
    it(`${testCase.id}`, () => {
      const excerpt = buildExcerpt(testCase.text, testCase.query, testCase.maxChars);
      expect(excerpt.length).toBeLessThanOrEqual(testCase.expect.maxLength);
      if (testCase.expect.includes !== undefined) expect(excerpt).toContain(testCase.expect.includes);
      if (testCase.expect.equals !== undefined) expect(excerpt).toBe(testCase.expect.equals);
      expect(excerpt.startsWith("…")).toBe(testCase.expect.startsWithEllipsis);
      expect(excerpt.endsWith("…")).toBe(testCase.expect.endsWithEllipsis);
    });
  }

  it("排序在 limit 之后截断，且同一批输入多次查询结果一致", () => {
    const testCase = dataset.ranking.find((item) => item.id === "limit-truncation");
    if (!testCase) throw new Error("missing limit-truncation case");
    const first = rankSearchDocuments(testCase.documents, testCase.query, testCase.limit);
    const second = rankSearchDocuments(testCase.documents, testCase.query, testCase.limit);
    expect(second.map((hit) => hit.document.id)).toEqual(first.map((hit) => hit.document.id));

    writeSuiteReport("context-search", {
      title: "压缩上下文检索",
      metrics: {
        排序用例数: dataset.ranking.length,
        片段用例数: dataset.excerpts.length,
        空命中用例: dataset.ranking.filter((item) => item.expect.ids.length === 0).length,
      },
      gates: [
        checkEqual("排序可复现", second.map((hit) => hit.document.id), first.map((hit) => hit.document.id)),
      ],
    });
  });
});
