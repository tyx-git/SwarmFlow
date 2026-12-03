// 压缩历史的检索：把 provider 返回的文档按相关度排序，并生成便于阅读的摘录。
// 本模块的排序/摘录是纯函数；文档来源由 buildSearchDocuments 从日志与归档组装。
import { join } from "node:path";
import type { LogEntry } from "./entry/types.js";
import type { CheckpointRecord } from "./storage/types.js";
import { buildActiveContextView, isSummary } from "./window.js";

export interface SearchDocument {
  // entry id 或 compression block id。
  id: string;
  // summary = 压缩块正文；entry = 归档的原始会话条目。
  kind: "summary" | "entry";
  // 可检索全文。
  text: string;
  turnIndex: number;
  timestamp: number;
  // summary 才有。
  blockId?: string;
  // entry 来自归档文件时的绝对路径。
  archiveFile?: string;
}

// 由 session 注入的检索源；未注入时 search_context 返回不可用。
export interface SearchProvider {
  search(query: string, limit: number): Promise<readonly SearchDocument[]>;
}

export interface SearchHit {
  document: SearchDocument;
  score: number;
}

const MAX_OCCURRENCES_PER_DOCUMENT = 20;
const PHRASE_WEIGHT = 5;
const TOKEN_WEIGHT = 1;
const EXCERPT_WINDOW = 120;
const EXCERPT_MAX_CHARS = 300;

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (count < MAX_OCCURRENCES_PER_DOCUMENT) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) break;
    count += 1;
    from = index + needle.length;
  }
  return count;
}

// 查询里的标点通常是句读，不是要匹配的内容：模型常把整个问句塞进来（「缓存断点？」）。
// 但标点夹在词中时是内容（「1.5 秒」里的小数点），所以只削掉词首尾的标点。
const EDGE_PUNCT_RE = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;

function tokenize(query: string): string[] {
  const tokens: string[] = [];
  for (const token of query.toLowerCase().split(/\s+/)) {
    const cleaned = token.replaceAll(EDGE_PUNCT_RE, "");
    if (cleaned.length > 0) tokens.push(cleaned);
  }
  return tokens;
}

function normalizeQuery(query: string): { phrase: string; tokens: string[] } {
  const tokens = tokenize(query.trim());
  return { phrase: tokens.join(" "), tokens };
}

function scoreDocument(
  document: SearchDocument,
  phrase: string,
  tokens: readonly string[],
): number {
  const haystack = document.text.toLowerCase();
  if (haystack.length === 0) return 0;

  let score = countOccurrences(haystack, phrase) * PHRASE_WEIGHT;
  for (const token of tokens) {
    score += countOccurrences(haystack, token) * TOKEN_WEIGHT;
  }
  return score;
}

/**
 * 按相关度返回命中的文档：整句命中优先，其次单词命中；同分按时间降序、
 * id 升序稳定排序。不回传未命中的文档。
 */
export function rankSearchDocuments(
  documents: readonly SearchDocument[],
  query: string,
  limit: number,
): SearchHit[] {
  const { phrase, tokens } = normalizeQuery(query);
  if (tokens.length === 0) return [];

  const hits: SearchHit[] = [];
  for (const document of documents) {
    const score = scoreDocument(document, phrase, tokens);
    if (score > 0) hits.push({ document, score });
  }

  hits.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.document.timestamp !== b.document.timestamp) {
      return b.document.timestamp - a.document.timestamp;
    }
    return a.document.id < b.document.id ? -1 : a.document.id > b.document.id ? 1 : 0;
  });

  return hits.slice(0, Math.max(0, limit));
}

/**
 * 生成命中位置的摘录：以首个命中为中点取窗口，折叠空白，越界处加 …。
 * 无命中时取开头；结果长度不超过 maxChars（截断时保留省略号预算）。
 */
export function buildExcerpt(
  text: string,
  query: string,
  maxChars: number = EXCERPT_MAX_CHARS,
): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "";
  if (collapsed.length <= maxChars) return collapsed;

  const window = Math.max(20, Math.min(EXCERPT_WINDOW, Math.floor(maxChars / 2)));
  const needle = normalizeQuery(query).phrase;
  const lower = collapsed.toLowerCase();

  let start = 0;
  let end = Math.min(collapsed.length, maxChars);
  const index = needle.length > 0 ? lower.indexOf(needle) : -1;
  if (index !== -1) {
    start = Math.max(0, index - window);
    end = Math.min(collapsed.length, index + needle.length + window);
  }

  const prefix = start > 0;
  const suffix = end < collapsed.length;
  let budget = maxChars - (prefix ? 1 : 0) - (suffix ? 1 : 0);
  budget = Math.max(0, budget);

  let excerpt = collapsed.slice(start, end);
  if (excerpt.length > budget) excerpt = excerpt.slice(0, budget);
  return `${prefix ? "…" : ""}${excerpt}${suffix ? "…" : ""}`;
}

function entryText(entry: LogEntry): string | null {
  const content = entry.content as Record<string, unknown> | null;
  if (content === null || typeof content !== "object") return null;
  const text = content["text"];
  return typeof text === "string" ? text : null;
}

/**
 * 把日志组装成可检索文档。两类来源：
 * - summary：只收活跃摘要。已被更晚摘要覆盖的旧摘要不进索引，否则同一条需求会重复占满
 *   topK，把承载它的原始条目挤下去。
 * - entry：所有带文本消息正文的条目，含已归档的原条目（这就是压缩后仍能召回需求的依据）。
 */
export function buildSearchDocuments(
  entries: readonly LogEntry[],
  checkpoints: readonly CheckpointRecord[] = [],
  archiveDir?: string,
): SearchDocument[] {
  const activeSummaryIds = new Set(buildActiveContextView(entries).summaries.map((summary) => summary.id));

  // 归档原条目不带 checkpointId，只有摘要/compact_context 带：用摘要的覆盖范围把
  // 「条目 → 归档文件」反推出来；更深的摘要（后出现）覆盖更早的映射。
  const checkpointByEntryId = new Map<string, string>();
  for (const entry of entries) {
    if (!isSummary(entry)) continue;
    const checkpointId = entry.meta?.["checkpointId"];
    if (typeof checkpointId !== "string") continue;
    for (const coveredId of entry.content.coveredEntryIds) checkpointByEntryId.set(coveredId, checkpointId);
  }
  const archiveFileByCheckpoint = new Map<string, string>();
  for (const checkpoint of checkpoints) archiveFileByCheckpoint.set(checkpoint.checkpointId, checkpoint.archiveFile);
  const resolveArchiveFile = (entryId: string): string | undefined => {
    const checkpointId = checkpointByEntryId.get(entryId);
    if (!checkpointId) return undefined;
    const archiveFile = archiveFileByCheckpoint.get(checkpointId) ?? `${checkpointId}.jsonl`;
    return archiveDir ? join(archiveDir, archiveFile) : archiveFile;
  };

  const documents: SearchDocument[] = [];
  for (const entry of entries) {
    if (entry.type === "summary" && !activeSummaryIds.has(entry.id)) continue;
    // compact_context 是每次提交都写一条的固定引言（外加续接说明），不是被折叠的内容：
    // 进索引后每次压缩都会多出几份几乎相同的文档，靠新鲜度挤占 topK，把真正承载需求的
    // 原始条目顶下去。折叠过的正文由 summary 与归档条目代表。
    if (entry.type === "compact_context") continue;
    if (entry.apiRole === null) continue;
    const text = entryText(entry);
    if (text === null || text.length === 0) continue;
    // topic 是模型给的「这段在谈什么」，只在检索里当关键词用，不进正文（正文要逐字节稳定）。
    const topic = entry.type === "summary" ? entry.meta?.["topic"] : undefined;
    const searchable =
      typeof topic === "string" && topic.length > 0 ? `${topic}\n${text}` : text;
    documents.push({
      id: entry.id,
      kind: entry.type === "summary" ? "summary" : "entry",
      text: searchable,
      turnIndex: entry.turnIndex,
      timestamp: entry.timestamp,
      ...(entry.type === "summary" ? { blockId: entry.meta?.["checkpointId"] as string | undefined } : {}),
      ...(entry.archived ? { archiveFile: resolveArchiveFile(entry.id) } : {}),
    });
  }
  return documents;
}

export interface ContextSearchProviderDeps {
  // 只读视图：每次 search 都重新组装文档，压缩提交后无需重建索引。
  log: { entries: readonly LogEntry[] };
  store?: { readCheckpoints(): Promise<readonly CheckpointRecord[]> };
  // 归档目录；给出时 archiveFile 为绝对路径，否则为归档文件名。
  archiveDir?: string;
}

export function createContextSearchProvider(deps: ContextSearchProviderDeps): SearchProvider {
  return {
    async search(query: string, limit: number): Promise<readonly SearchDocument[]> {
      const checkpoints = deps.store ? await deps.store.readCheckpoints() : [];
      const documents = buildSearchDocuments(deps.log.entries, checkpoints, deps.archiveDir);
      return rankSearchDocuments(documents, query, limit).map((hit) => hit.document);
    },
  };
}
