// 上下文子系统评测：把 evaluation/context/*.jsonl 的用例灌进真实的 CompactFlow 与
// projectToApiMessages，只暴露「工程上要求成立」的观察值（顺序、覆盖关系、提交点、
// 是否零副作用），不把实现内部的 id 命名和 token 计数值写进数据集。
import { isDeepStrictEqual } from "node:util";

import { CompactFlow } from "../../../src/context/compact/flow.js";
import type { CompactResult, SummarizeRequest, SummarizeResult } from "../../../src/context/compact/types.js";
import type { CompactThresholds } from "../../../src/context/compact/threshold.js";
import {
  createAssistantText,
  createCompactContext,
  createCompactMarker,
  createReasoning,
  createSummary,
  createSystemPrompt,
  createTokenUpdate,
  createToolCall,
  createToolResult,
  createUserMessage,
} from "../../../src/context/entry/factories.js";
import type { EntryType, LogEntry } from "../../../src/context/entry/types.js";
import { JsonlContextLog } from "../../../src/context/log.js";
import { ContextManager } from "../../../src/context/manager.js";
import { projectToApiMessages, type ApiProjectionOptions, type InternalMessage } from "../../../src/context/projection/api.js";
import { defaultTokenEstimator } from "../../../src/context/token.js";
import { FailCommitMemoryStore, MemoryStore } from "../../context/helpers.js";
import { readJsonLines, readJsonFile } from "./dataset.js";

const BUDGET_CONTEXT_LENGTH = 1000;
const BUDGET_MAX_OUTPUT_TOKENS = 200;
const CONFIGURED_BUDGET = BUDGET_CONTEXT_LENGTH - BUDGET_MAX_OUTPUT_TOKENS; // 800
const WORKSPACE_FLOOR_PCT = 0.4;
const VALID_CONTINUATION = "The user is verifying compaction behavior. ".repeat(10).slice(0, 250);

type SeedItem =
  | { type: "system"; text: string }
  | { type: "user"; turn: number; text: string }
  | { type: "assistant"; turn: number; text: string; round?: number }
  | { type: "reasoning"; turn: number; text: string; round?: number }
  | { type: "tool_call"; turn: number; round?: number; callId: string; name: string; arguments: unknown }
  | { type: "tool_result"; turn: number; round?: number; callId: string; name: string; content: string; isError?: boolean }
  | { type: "token_update"; turn: number; inputTokens: number; outputTokens: number };

export interface CompactCase {
  id: string;
  requirement?: string;
  notes?: string;
  // 该用例是否代表「长会话」并计入压缩比指标；短会话的 continuation 开销大于被折叠内容，
  // 压缩后反而更长，这是正常现象，不该拉低整体压缩比。
  measuresCompression?: boolean;
  seed: SeedItem[];
  preserveRecentMessages: number;
  preserveRecentTokens?: number;
  protectedTools?: string[];
  thresholds?: Partial<CompactThresholds>;
  origin?: "auto" | "manual" | "before_turn" | "mid_turn";
  runs?: number;
  // 第一次含提交点的写入失败：观测「提交失败时日志与内存都不留半截折叠」。
  commitFailsOnce?: boolean;
  // 提交点写失败发生在归档之后，归档文件按设计保留、由下一次提交复用同名文件。
  allowArchiveResidue?: boolean;
  summarize: { mode: "valid" | "too_short" | "huge" | "partial" | "too_long" | "control_marker" | "no_reply" };
  expect: Record<string, unknown>;
}

type ExtraSeedItem =
  | { type: "compact_marker"; turn: number; markerType?: "plan_advance" | "auto_compact" | "context_reset" }
  | { type: "compact_context"; turn: number; checkpointId?: string; text?: string }
  | { type: "summary"; turn: number; checkpointId?: string; text?: string; coveredEntryIds?: string[] };

export type ProjectionSeedItem = (SeedItem | ExtraSeedItem) & { discarded?: boolean };

export interface ProjectionCase {
  id: string;
  notes?: string;
  options?: Pick<ApiProjectionOptions, "enforceToolCallProtocol" | "requiresAlternatingRoles" | "ephemeralTail">;
  seed: ProjectionSeedItem[];
  expect: Record<string, unknown>;
}

function entryId(log: JsonlContextLog, type: EntryType): string {
  return log.ids.next(type);
}

function buildSeedEntry(log: JsonlContextLog, item: ProjectionSeedItem): LogEntry {
  switch (item.type) {
    case "system":
      return createSystemPrompt(entryId(log, "system_prompt"), item.text ?? "");
    case "user":
      return createUserMessage(entryId(log, "user_message"), item.turn, item.text ?? "");
    case "assistant":
      return createAssistantText(entryId(log, "assistant_text"), item.turn, item.round ?? 1, item.text ?? "");
    case "reasoning":
      return createReasoning(entryId(log, "reasoning"), item.turn, item.round ?? 1, item.text ?? "");
    case "tool_call":
      return createToolCall(entryId(log, "tool_call"), item.turn, item.round ?? 1, {
        id: item.callId,
        name: item.name,
        arguments: item.arguments,
      });
    case "tool_result":
      return createToolResult(entryId(log, "tool_result"), item.turn, item.round ?? 1, {
        toolCallId: item.callId,
        toolName: item.name,
        content: item.content,
        isError: item.isError,
      });
    case "token_update":
      return createTokenUpdate(entryId(log, "token_update"), item.turn, {
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        source: "estimate",
      });
    case "compact_marker":
      return createCompactMarker(entryId(log, "compact_marker"), item.turn, item.markerType ?? "plan_advance");
    case "compact_context":
      return createCompactContext(
        entryId(log, "compact_context"),
        item.turn,
        item.checkpointId ?? "cp-001",
        item.text ?? "",
      );
    case "summary":
      return createSummary(
        entryId(log, "summary"),
        item.turn,
        item.checkpointId ?? "cp-001",
        item.text ?? "",
        item.coveredEntryIds ?? [],
        [],
        1,
      );
    default:
      throw new Error(`Unsupported seed type: ${JSON.stringify(item)}`);
  }
}

function buildLog(seed: readonly ProjectionSeedItem[]): { log: JsonlContextLog; discardedIds: string[] } {
  const log = new JsonlContextLog(new MemoryStore());
  const discardedIds: string[] = [];
  const entries: LogEntry[] = [];
  for (const item of seed) {
    const entry = buildSeedEntry(log, item);
    entries.push(entry);
    if (item.discarded === true) discardedIds.push(entry.id);
  }
  log.appendMany(entries);
  if (discardedIds.length > 0) log.patchFlags(discardedIds, { discarded: true });
  return { log, discardedIds };
}

function makeSummarize(mode: CompactCase["summarize"]["mode"]) {
  return async (request: SummarizeRequest): Promise<SummarizeResult> => {
    const summaries = request.ranges.map((range, index) => ({
      rangeIndex: index,
      text: `summary of ${range.entryIds.length} entries covering the earlier turns of this conversation`,
    }));
    if (mode === "too_short") return { summaries, continuation: "ok" };
    if (mode === "huge") return { summaries, continuation: "x".repeat(2000) };
    if (mode === "too_long") {
      return { summaries: summaries.map((item) => ({ ...item, text: "y".repeat(21_000) })), continuation: VALID_CONTINUATION };
    }
    // 只回第一批：模拟摘要模型漏掉某个范围。
    if (mode === "partial") return { summaries: summaries.slice(0, 1), continuation: VALID_CONTINUATION };
    if (mode === "control_marker") return { summaries, continuation: `${VALID_CONTINUATION} [[not allowed]]` };
    if (mode === "no_reply") return { summaries, continuation: "<NO_REPLY>" };
    return { summaries, continuation: VALID_CONTINUATION };
  };
}

function countCheckpoints(records: readonly { op: string }[]): number {
  return records.filter((record) => record.op === "checkpoint").length;
}

function collectAppendedKinds(entries: readonly LogEntry[], seedCount: number): string[] {
  return entries.slice(seedCount).map((entry) => entry.type);
}

function summaryCoverage(entries: readonly LogEntry[]): string[] {
  const covered: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "summary") continue;
    covered.push(...(entry.content as { coveredEntryIds: string[] }).coveredEntryIds);
  }
  return covered;
}

export interface CompactCaseOutcome extends Record<string, unknown> {
  statuses: string[];
  reasons: string[];
  status: string;
  reason: string | undefined;
  code: string | undefined;
  coveredEntries: number | undefined;
  summaryEntries: number | undefined;
  postTokens: number | undefined;
  archivesCount: number;
  archiveEntries: number | undefined;
  recordsCount: number;
  checkpointCount: number;
  checkpointLast: boolean;
  appendedKinds: string[];
  originalEntriesRetained: number;
  summaryCoversArchived: boolean;
  postTokensWithinBudget: boolean;
  logUnchanged: boolean;
  logEntryCount: number;
  // 折叠后被归档的种子条目类型（用于验证 reasoning/tool 条目确实参与折叠）。
  archivedTypes: string[];
  // 折叠后被归档的种子条目工具名（protectedTools 语义）。
  archivedToolNames: string[];
  // 折叠后仍留在活动上下文的种子工具名（protectedTools 保护的对象）。
  survivedToolNames: string[];
  // 本次归档掉的条目在折叠前占用的估算 token（压缩比的分母）。
  archivedTokens: number;
  // 每次归档包含的条目类型集合，按下标对应 checkpoint 顺序。
  archiveTypeSets: string[][];
}

export async function runCompactCase(testCase: CompactCase): Promise<CompactCaseOutcome> {
  const store = testCase.commitFailsOnce === true ? new FailCommitMemoryStore() : new MemoryStore();
  const log = new JsonlContextLog(store);
  const seedEntries = testCase.seed.map((item) => buildSeedEntry(log, item));
  log.appendMany(seedEntries);
  await log.flush();
  const seededRecords = store.records.length;

  const manager = new ContextManager({
    getModelConfig: () => ({ context_length: BUDGET_CONTEXT_LENGTH, max_output_tokens: BUDGET_MAX_OUTPUT_TOKENS }),
    getBudgetPercent: () => 100,
  });
  const flow = new CompactFlow({
    log,
    store,
    manager,
    summarize: makeSummarize(testCase.summarize.mode),
    preserveRecentMessages: testCase.preserveRecentMessages,
    ...(testCase.preserveRecentTokens === undefined
      ? {}
      : { preserveRecentTokens: testCase.preserveRecentTokens }),
    ...(testCase.protectedTools === undefined ? {} : { protectedTools: testCase.protectedTools }),
    ...(testCase.thresholds === undefined ? {} : { thresholds: testCase.thresholds }),
  });

  const before = structuredClone(log.entries);
  const runs = testCase.runs ?? 1;
  const origin = testCase.origin ?? "auto";
  const results: CompactResult[] = [];
  for (let index = 0; index < runs; index += 1) {
    results.push(await flow.run(origin));
  }

  const last = results[results.length - 1];
  const entries = log.entries;
  const committed = last.status === "committed" ? last : null;
  const failed = last.status === "failed" ? last : null;
  const coveredIds = summaryCoverage(entries);
  const archivedSeedIds = seedEntries.filter((entry) => entries.find((e) => e.id === entry.id)?.archived === true);
  const coveredSet = new Set(coveredIds);
  const archivedTypeSet = new Set(archivedSeedIds.map((entry) => entry.type));
  const archivedTokens = archivedSeedIds.reduce((total, entry) => total + defaultTokenEstimator.estimateEntry(entry), 0);

  return {
    statuses: results.map((result) => result.status),
    reasons: results.flatMap((result) => (result.status === "skipped" ? [result.reason] : [])),
    status: last.status,
    reason: last.status === "skipped" ? last.reason : undefined,
    code: failed?.error.code,
    coveredEntries: committed?.coveredEntries,
    summaryEntries: committed?.summaryEntries,
    postTokens: committed?.postTokens,
    archivesCount: store.archives.length,
    archiveEntries: store.archives[0]?.entries.length,
    recordsCount: store.records.length - seededRecords,
    checkpointCount: countCheckpoints(store.records),
    checkpointLast: store.records.length > 0 && store.records[store.records.length - 1].op === "checkpoint",
    appendedKinds: collectAppendedKinds(entries, seedEntries.length),
    originalEntriesRetained: archivedSeedIds.length,
    summaryCoversArchived:
      archivedSeedIds.length === coveredIds.length && archivedSeedIds.every((entry) => coveredSet.has(entry.id)),
    postTokensWithinBudget: (committed?.postTokens ?? 0) <= CONFIGURED_BUDGET * (1 - WORKSPACE_FLOOR_PCT),
    logUnchanged: isDeepStrictEqual(before, entries),
    logEntryCount: entries.length,
    archivedTypes: [...archivedTypeSet].sort(),
    archivedToolNames: archivedSeedIds
      .filter((entry): entry is LogEntry<"tool_call"> => entry.type === "tool_call")
      .map((entry) => entry.content.name)
      .sort(),
    survivedToolNames: seedEntries
      .filter((entry): entry is LogEntry<"tool_call"> => entry.type === "tool_call")
      .filter((entry) => entries.find((candidate) => candidate.id === entry.id)?.archived !== true)
      .map((entry) => entry.content.name)
      .sort(),
    archivedTokens,
    archiveTypeSets: store.archives.map((archive) => [...new Set(archive.entries.map((entry) => entry.type))].sort()),
  };
}

function messageContent(message: InternalMessage): string {
  const content = message["content"];
  return typeof content === "string" ? content : JSON.stringify(content);
}

export interface ProjectionOutcome extends Record<string, unknown> {
  roles: string[];
  messageCount: number;
  stablePrefixEnd: number;
  toolCallIds: string[];
  // tool_result 的顺序就是 provider 看到的顺序，调用与结果必须一一对应
  toolResultIds: string[];
  // thinking 块与 is_error 标记属于协议细节，模型侧会读，必须能断言
  thinkingTexts: string[];
  errorCount: number;
  ephemeralTailCount: number;
  assistantSummaryCount: number;
  messageContents: string[];
  lastContent: string | null;
  errorCode: string | null;
}

export function runProjectionCase(testCase: ProjectionCase): ProjectionOutcome {
  const { log } = buildLog(testCase.seed);
  let messages: InternalMessage[] = [];
  let stablePrefixEnd = 0;
  let errorCode: string | null = null;
  try {
    const result = projectToApiMessages(log.entries, testCase.options ?? {});
    messages = result.messages;
    stablePrefixEnd = result.stablePrefixEnd;
  } catch (error) {
    errorCode = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "UNKNOWN");
  }

  const toolCallIds: string[] = [];
  for (const message of messages) {
    const calls = message["tool_calls"];
    if (!Array.isArray(calls)) continue;
    for (const call of calls as Array<{ id?: unknown }>) {
      if (typeof call.id === "string") toolCallIds.push(call.id);
    }
  }

  return {
    roles: messages.map((message) => String(message["role"])),
    messageCount: messages.length,
    stablePrefixEnd,
    toolCallIds,
    toolResultIds: messages
      .filter((message) => message["role"] === "tool_result")
      .map((message) => String(message["tool_call_id"] ?? "")),
    thinkingTexts: messages
      .map((message) => message["thinking"])
      .filter((value): value is string => typeof value === "string"),
    errorCount: messages.filter((message) => message["is_error"] === true).length,
    ephemeralTailCount: messages.filter((message) => message["_ephemeral_tail"] === true).length,
    assistantSummaryCount: messages.filter((message) => message["_summary"] === true).length,
    messageContents: messages.map(messageContent),
    lastContent: messages.length > 0 ? messageContent(messages[messages.length - 1]) : null,
    errorCode,
  };
}

/** 只取数据集声明过的键，并保证数据集没有写错键名。 */
export function expectable(
  outcome: Record<string, unknown>,
  expect: Record<string, unknown>,
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of Object.keys(expect)) picked[key] = outcome[key];
  return picked;
}

export function loadCompactCases(): CompactCase[] {
  return readJsonLines<CompactCase>("context/compact-cases.jsonl");
}

export function loadProjectionCases(): ProjectionCase[] {
  return readJsonFile<ProjectionCase[]>("context/projection-cases.json");
}
