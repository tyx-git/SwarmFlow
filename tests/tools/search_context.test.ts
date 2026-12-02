import { describe, expect, it } from "vitest";

import type { SearchDocument, SearchProvider } from "../../src/context/search.js";
import { isToolsSuccess, type ToolsResult } from "../../src/error/base.js";
import type { ToolContext, ToolOutcome, ToolResult } from "../../src/tools/share/types.js";
import { executeSearchContext } from "../../src/tools/search_context.js";

function makeContext(provider?: SearchProvider): ToolContext {
  return {
    workspaceRoot: "C:\\workspace",
    ...(provider ? { searchContext: provider } : {}),
  };
}

function makeDocument(
  overrides: Partial<SearchDocument> & { id: string; text: string },
): SearchDocument {
  return { kind: "entry", turnIndex: 0, timestamp: 0, ...overrides };
}

function resultOf(outcome: ToolOutcome): ToolResult {
  if (!isToolsSuccess<ToolResult>(outcome)) {
    throw new Error("expected a success outcome");
  }
  return outcome.message;
}

function expectError(outcome: ToolOutcome): ToolsResult<string> {
  expect(outcome.ok).toBe(false);
  if (isToolsSuccess(outcome)) throw new Error("expected an error outcome");
  return outcome;
}

function expectText(outcome: ToolOutcome): string {
  expect(outcome.ok).toBe(true);
  const block = resultOf(outcome).content[0];
  if (block.type !== "text") throw new Error("expected a text block");
  return block.text;
}

describe("executeSearchContext", () => {
  it("formats ranked matches with block ids and archive paths", async () => {
    const provider: SearchProvider = {
      async search() {
        return [
          makeDocument({
            id: "cp-001",
            kind: "summary",
            blockId: "cp-001",
            turnIndex: 12,
            timestamp: 2,
            text: "we fixed the token refresh loop",
          }),
          makeDocument({
            id: "tr-018",
            turnIndex: 9,
            timestamp: 1,
            text: "token refresh failed with 401",
            archiveFile: "C:\\sessions\\s1\\archive\\cp-001.jsonl",
          }),
        ];
      },
    };

    const outcome = await executeSearchContext(
      { query: "token refresh" },
      makeContext(provider),
    );
    const text = expectText(outcome);
    expect(text.startsWith('Found 2 matches in compressed context for "token refresh".')).toBe(true);
    expect(text).toContain("[summary] cp-001");
    expect(text).toContain("block cp-001");
    expect(text).toContain("[entry] tr-018");
    expect(text).toContain("source: C:\\sessions\\s1\\archive\\cp-001.jsonl");

    if (!outcome.ok) throw new Error("expected success");
    const matches = resultOf(outcome).meta?.["matches"] as Array<Record<string, unknown>>;
    expect(matches).toHaveLength(2);
    expect(matches[0]["id"]).toBe("cp-001");
    expect(matches[1]["archiveFile"]).toBe("C:\\sessions\\s1\\archive\\cp-001.jsonl");
  });

  it("reports an unavailable provider instead of returning an empty result", async () => {
    const error = expectError(await executeSearchContext({ query: "anything" }, makeContext()));
    expect(error.code).toBe("SEARCH_CONTEXT_UNAVAILABLE");
  });

  it("wraps provider failures", async () => {
    const provider: SearchProvider = {
      async search() {
        throw new Error("boom");
      },
    };
    const error = expectError(await executeSearchContext({ query: "x" }, makeContext(provider)));
    expect(error.code).toBe("SEARCH_CONTEXT_FAILED");
    expect(error.message).toContain("boom");
  });

  it("rejects blank queries and out-of-range limits", async () => {
    const provider: SearchProvider = {
      async search() {
        return [];
      },
    };
    const invalid = async (input: { query: string; limit?: number }) =>
      expectError(await executeSearchContext(input, makeContext(provider))).code;

    expect(await invalid({ query: "" })).toBe("SEARCH_CONTEXT_INVALID_ARGUMENT");
    expect(await invalid({ query: "   " })).toBe("SEARCH_CONTEXT_INVALID_ARGUMENT");
    expect(await invalid({ query: "x", limit: 0 })).toBe("SEARCH_CONTEXT_INVALID_ARGUMENT");
    expect(await invalid({ query: "x", limit: 51 })).toBe("SEARCH_CONTEXT_INVALID_ARGUMENT");
    expect(await invalid({ query: "x", limit: 1.5 })).toBe("SEARCH_CONTEXT_INVALID_ARGUMENT");
  });

  it("passes the default limit (10) to the provider", async () => {
    const calls: Array<{ query: string; limit: number }> = [];
    const provider: SearchProvider = {
      async search(query, limit) {
        calls.push({ query, limit });
        return [];
      },
    };
    const outcome = await executeSearchContext({ query: "needle" }, makeContext(provider));
    expectText(outcome);
    expect(calls).toEqual([{ query: "needle", limit: 10 }]);
  });

  it("returns a success message when nothing matches", async () => {
    const provider: SearchProvider = {
      async search() {
        return [];
      },
    };
    const text = expectText(
      await executeSearchContext({ query: "nothing" }, makeContext(provider)),
    );
    expect(text).toBe('No matches in compressed context for "nothing".');
  });

  it("trims matches to the requested limit", async () => {
    const provider: SearchProvider = {
      async search() {
        return [
          makeDocument({ id: "a", text: "needle" }),
          makeDocument({ id: "b", text: "needle" }),
          makeDocument({ id: "c", text: "needle" }),
        ];
      },
    };
    const outcome = await executeSearchContext(
      { query: "needle", limit: 2 },
      makeContext(provider),
    );
    expectText(outcome);
    if (!outcome.ok) throw new Error("expected success");
    const matches = resultOf(outcome).meta?.["matches"] as Array<Record<string, unknown>>;
    expect(matches).toHaveLength(2);
  });
});
