import { describe, expect, it } from "vitest";

import {
  createUserMessage,
  createCompactContext,
  createCompactMarker,
  createSummary,
  createSystemPrompt,
  createToolCall,
  createAssistantText,
} from "../../src/context/entry/factories.js";
import type { LogEntry } from "../../src/context/entry/types.js";
import {
  buildExcerpt,
  buildSearchDocuments,
  createContextSearchProvider,
  rankSearchDocuments,
  type SearchDocument,
} from "../../src/context/search.js";
import type { CheckpointRecord } from "../../src/context/storage/types.js";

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

describe("buildSearchDocuments", () => {
  function checkpoint(checkpointId: string, compactIndex: number): CheckpointRecord {
    return {
      checkpointId,
      archiveFile: `${checkpointId}.jsonl`,
      archiveIndexFile: `${checkpointId}.meta.json`,
      compactIndex,
      scenario: "manual",
      markerId: `cm-${String(compactIndex).padStart(3, "0")}`,
      contextId: "§abcd§",
    };
  }

  function foldedEntries(): LogEntry[] {
    const user = createUserMessage("user-001", 1, "把命令转入后台");
    user.archived = true;
    const assistant = createAssistantText("asst-001", 1, 1, "收到");
    assistant.archived = true;
    return [
      createSystemPrompt("sys-001", "system"),
      createUserMessage("user-002", 2, "current turn"),
      user,
      assistant,
      createCompactMarker("cm-001", 2, "auto_compact"),
      createSummary("sum-001", 2, "cp-001", "压缩摘要：把命令转入后台", ["user-001", "asst-001"], ["m00001"], 1),
    ];
  }

  it("只索引活跃摘要与带文本的条目，归档条目带 archiveFile", () => {
    const documents = buildSearchDocuments(foldedEntries(), [checkpoint("cp-001", 1)]);
    expect(documents.map((document) => [document.id, document.kind, document.archiveFile])).toEqual([
      ["sys-001", "entry", undefined],
      ["user-002", "entry", undefined],
      ["user-001", "entry", "cp-001.jsonl"],
      ["asst-001", "entry", "cp-001.jsonl"],
      ["sum-001", "summary", undefined],
    ]);
    expect(documents[4].blockId).toBe("cp-001");
  });

  it("给出归档目录时 archiveFile 是绝对路径，并跳过无文本条目", () => {
    const entries = [...foldedEntries(), createToolCall("tc-001", 1, 1, { id: "call-1", name: "read_file", arguments: {} })];
    const documents = buildSearchDocuments(entries, [checkpoint("cp-001", 1)], "C:\\sessions\\s1\\archive");
    const archived = documents.find((document) => document.id === "user-001");
    expect(archived?.archiveFile).toBe("C:\\sessions\\s1\\archive\\cp-001.jsonl");
    expect(documents.some((document) => document.id === "tc-001")).toBe(false);
  });

  it("被更晚摘要覆盖的旧摘要不进索引（否则会挤掉承载需求的原始条目）", () => {
    const entries: LogEntry[] = [
      createSystemPrompt("sys-001", "system"),
      createUserMessage("user-001", 1, "需求原文"),
      createCompactMarker("cm-001", 1, "auto_compact"),
      createSummary("sum-001", 1, "cp-001", "旧摘要", ["user-001"], [], 1),
      createCompactMarker("cm-002", 2, "auto_compact"),
      createSummary("sum-002", 2, "cp-002", "新摘要", ["sum-001"], [], 2),
      createUserMessage("user-002", 2, "继续"),
    ];
    const documents = buildSearchDocuments(entries);
    expect(documents.map((document) => document.id)).toEqual(["sys-001", "user-001", "sum-002", "user-002"]);
  });

  it("compact_context 不进索引：每次压缩都写的固定引言会挤占 topK", () => {
    const entries: LogEntry[] = [
      createSystemPrompt("sys-001", "system"),
      createUserMessage("user-001", 1, "把命令转入后台"),
      createCompactMarker("cm-001", 1, "auto_compact"),
      createCompactContext("cc-001", 1, "cp-001", "[Compressed conversation section]\n把命令转入后台"),
      createSummary("sum-001", 1, "cp-001", "压缩摘要", ["user-001"], [], 1),
      createUserMessage("user-002", 2, "继续"),
    ];
    const documents = buildSearchDocuments(entries);
    expect(documents.map((document) => document.id)).toEqual(["sys-001", "user-001", "sum-001", "user-002"]);
  });

  it("摘要的 meta.topic 前置进检索文本，但不动 summary 正文", () => {
    const entries: LogEntry[] = [
      createSystemPrompt("sys-001", "system"),
      createUserMessage("user-001", 1, "把命令转入后台"),
      createCompactMarker("cm-001", 1, "auto_compact"),
      createSummary("sum-001", 1, "cp-001", "压缩摘要正文", ["user-001"], [], 1, "bash 超时改后台"),
    ];
    const documents = buildSearchDocuments(entries);
    const summaryDocument = documents.find((document) => document.id === "sum-001");
    expect(summaryDocument?.text).toBe("bash 超时改后台\n压缩摘要正文");
    // 正文保持原样：同一段历史重复进请求必须产生同一份文本（C-2）。
    const summaryEntry = entries[3] as LogEntry<"summary">;
    expect(summaryEntry.content.text).toBe("压缩摘要正文");
    // topic 也能被检索到。
    expect(rankSearchDocuments(documents, "超时改后台", 5).map((hit) => hit.document.id)).toEqual(["sum-001"]);
  });

  it("provider 每次按当前日志重算，压缩后新增的归档立刻可检索", async () => {
    const entries = foldedEntries();
    const provider = createContextSearchProvider({
      log: { entries },
      store: { readCheckpoints: async () => [checkpoint("cp-001", 1)] },
      archiveDir: "/sessions/s1/archive",
    });

    const before = await provider.search("转入后台", 5);
    expect(before.map((document) => document.id)).toEqual(["sum-001", "user-001"]);

    const summary = entries[5] as LogEntry<"summary">;
    (summary.content as { text: string }).text = "无关内容";
    const after = await provider.search("转入后台", 5);
    expect(after.map((document) => document.id)).toEqual(["user-001"]);
  });
});

describe("检索索引复用", () => {
  function checkpointOf(checkpointId: string, compactIndex: number): CheckpointRecord {
    return {
      checkpointId,
      archiveFile: `${checkpointId}.jsonl`,
      archiveIndexFile: `${checkpointId}.meta.json`,
      compactIndex,
      scenario: "manual",
      markerId: `cm-${String(compactIndex).padStart(3, "0")}`,
      contextId: "§0001§",
    };
  }

  function makeLog(): { entries: LogEntry[]; revision: number } {
    const user = createUserMessage("user-001", 1, "把命令转入后台");
    user.archived = true;
    return {
      entries: [
        createSystemPrompt("sys-001", "system"),
        user,
        createCompactMarker("cm-001", 1, "auto_compact"),
        createSummary("sum-001", 1, "cp-001", "压缩摘要：把命令转入后台", ["user-001"], ["m00001"], 1),
      ],
      revision: 1,
    };
  }

  it("revision 不变时复用文档对象，原地改内容不会被看到", async () => {
    const log = makeLog();
    const provider = createContextSearchProvider({
      log,
      store: { readCheckpoints: async () => [checkpointOf("cp-001", 1)] },
    });

    const before = await provider.search("转入后台", 5);
    expect(before.map((document) => document.id)).toEqual(["sum-001", "user-001"]);

    // 缓存按条目对象身份判定：原地改不算变化（这正是 appendMany/patchFlags 的替换语义）。
    (log.entries[3] as LogEntry<"summary">).content.text = "无关内容";
    const after = await provider.search("转入后台", 5);
    expect(after.map((document) => document.id)).toEqual(["sum-001", "user-001"]);
    expect(after[0]).toBe(before[0]);
  });

  it("revision 变化时只重算变化的文档，未变条目仍是同一个文档对象", async () => {
    const log = makeLog();
    const provider = createContextSearchProvider({
      log,
      store: { readCheckpoints: async () => [checkpointOf("cp-001", 1)] },
    });

    const before = await provider.search("转入后台", 5);
    log.entries.push(createUserMessage("user-002", 2, "部署脚本"));
    log.revision += 1;
    const after = await provider.search("部署脚本", 5);

    expect(after.map((document) => document.id)).toEqual(["user-002"]);
    const reused = after.find((document) => document.id === "user-002");
    expect(reused).toBeDefined();
    expect(before.find((document) => document.id === "user-002")).toBeUndefined();

    const afterAgain = await provider.search("转入后台", 5);
    expect(afterAgain[0]).toBe(before[0]);
  });

  it("折叠缓存预算为 0 时结果不变（缓存只是加速）", async () => {
    const log = makeLog();
    const provider = createContextSearchProvider({
      log,
      store: { readCheckpoints: async () => [checkpointOf("cp-001", 1)] },
      maxFoldedChars: 0,
    });

    // ASCII 查询走折叠路径：大小写不敏感仍然成立。
    log.entries.push(createUserMessage("user-009", 2, "Sleep 3 seconds"));
    log.revision += 1;
    expect((await provider.search("sleep", 5)).map((document) => document.id)).toEqual(["user-009"]);
    expect((await provider.search("SLEEP", 5)).map((document) => document.id)).toEqual(["user-009"]);
  });

  it("查询不含 ASCII 字母时跳过折叠，仍能命中带大写英文的文档", async () => {
    const log = makeLog();
    const provider = createContextSearchProvider({
      log,
      store: { readCheckpoints: async () => [checkpointOf("cp-001", 1)] },
    });
    log.entries.push(createUserMessage("user-009", 2, "HELLO 世界"));
    log.revision += 1;

    expect((await provider.search("世界", 5)).map((document) => document.id)).toEqual(["user-009"]);
  });
});
