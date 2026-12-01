import { describe, expect, it } from "vitest";

import {
  buildExcerpt,
  rankSearchDocuments,
  type SearchDocument,
} from "../../src/context/search.js";

function makeDocument(
  overrides: Partial<SearchDocument> & { id: string; text: string },
): SearchDocument {
  return {
    kind: "entry",
    turnIndex: 0,
    timestamp: 0,
    ...overrides,
  };
}

describe("rankSearchDocuments", () => {
  it("ranks a whole-phrase hit above token-only hits", () => {
    const documents = [
      makeDocument({ id: "token-only", text: "token and refresh as separate words" }),
      makeDocument({ id: "phrase", text: "the token refresh failed" }),
    ];
    const hits = rankSearchDocuments(documents, "token refresh", 10);
    expect(hits.map((hit) => hit.document.id)).toEqual(["phrase", "token-only"]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it("matches case-insensitively", () => {
    const hits = rankSearchDocuments(
      [makeDocument({ id: "doc", text: "Token Refresh Loop" })],
      "token refresh",
      10,
    );
    expect(hits).toHaveLength(1);
  });

  it("matches CJK substrings without whitespace tokenization", () => {
    const hits = rankSearchDocuments(
      [makeDocument({ id: "cjk", text: "上下文压缩策略与摘要" })],
      "压缩",
      10,
    );
    expect(hits.map((hit) => hit.document.id)).toEqual(["cjk"]);
  });

  it("breaks score ties by newest timestamp and then by id", () => {
    const documents = [
      makeDocument({ id: "b-old", text: "match", timestamp: 1 }),
      makeDocument({ id: "a-new", text: "match", timestamp: 2 }),
      makeDocument({ id: "b-new", text: "match", timestamp: 2 }),
    ];
    const hits = rankSearchDocuments(documents, "match", 10);
    expect(hits.map((hit) => hit.document.id)).toEqual(["a-new", "b-new", "b-old"]);
  });

  it("honors the limit and drops non-matching documents", () => {
    const documents = [
      makeDocument({ id: "one", text: "needle here" }),
      makeDocument({ id: "two", text: "needle again" }),
      makeDocument({ id: "three", text: "needle once more" }),
      makeDocument({ id: "none", text: "nothing relevant" }),
    ];
    const hits = rankSearchDocuments(documents, "needle", 2);
    expect(hits).toHaveLength(2);
  });

  it("returns no hits for an empty query or empty documents", () => {
    expect(rankSearchDocuments([makeDocument({ id: "x", text: "content" })], "   ", 10)).toEqual([]);
    expect(rankSearchDocuments([], "content", 10)).toEqual([]);
    expect(rankSearchDocuments([makeDocument({ id: "blank", text: "" })], "content", 10)).toEqual([]);
  });

  it("does not mutate the input documents", () => {
    const documents = Object.freeze([
      makeDocument({ id: "a", text: "match", timestamp: 1 }),
      makeDocument({ id: "b", text: "match", timestamp: 2 }),
    ]);
    rankSearchDocuments(documents, "match", 10);
    expect(documents[0].id).toBe("a");
    expect(documents[1].id).toBe("b");
  });
});

describe("buildExcerpt", () => {
  it("centers the window on the first match with ellipses on both sides", () => {
    const text = `${"x".repeat(300)} needle ${"y".repeat(300)}`;
    const excerpt = buildExcerpt(text, "needle", 300);
    expect(excerpt).toContain("needle");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(300);
  });

  it("collapses whitespace", () => {
    expect(buildExcerpt("a\n\n  b\t c", "b", 300)).toBe("a b c");
  });

  it("falls back to the head when the query does not match", () => {
    const excerpt = buildExcerpt("z".repeat(500), "needle", 100);
    expect(excerpt.length).toBeLessThanOrEqual(100);
    expect(excerpt.startsWith("z")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("returns an empty string for blank text", () => {
    expect(buildExcerpt("   \n\t", "needle", 100)).toBe("");
  });
});
