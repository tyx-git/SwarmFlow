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
  haystack: string,
): number {
  if (haystack.length === 0) return 0;

  let score = countOccurrences(haystack, phrase) * PHRASE_WEIGHT;
  for (const token of tokens) {
    score += countOccurrences(haystack, token) * TOKEN_WEIGHT;
  }
  return score;
}

export interface RankSearchOptions {
  // 调用方缓存的「折叠后文本」（小写）。缺省时按需 document.text.toLowerCase()。
  foldedText?: (document: SearchDocument) => string;
}

/**
 * 按相关度返回命中的文档：整句命中优先，其次单词命中；同分按时间降序、
 * id 升序稳定排序。不回传未命中的文档。
 */
export function rankSearchDocuments(
  documents: readonly SearchDocument[],
  query: string,
  limit: number,
  options: RankSearchOptions = {},
): SearchHit[] {
  const { phrase, tokens } = normalizeQuery(query);
  if (tokens.length === 0) return [];

  // 查询里没有 ASCII 字母时，大小写折叠对匹配没有任何影响（CJK 没有大小写）；
  // 跳过它能省掉整份文档的小写副本——6 万条规模下这是 rank 峰值的主要来源。
  const needsFold = /[A-Za-z]/.test(query);
  const haystackOf = (document: SearchDocument): string => {
    if (!needsFold) return document.text;
    // 文档里没有大写字母时，它本身就是自己的小写形式：连副本都不用建。
    if (!/[A-Z]/.test(document.text)) return document.text;
    return options.foldedText ? options.foldedText(document) : document.text.toLowerCase();
  };

  const hits: SearchHit[] = [];
  for (const document of documents) {
    const score = scoreDocument(document, phrase, tokens, haystackOf(document));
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

function toSearchDocument(
  entry: LogEntry,
  active: boolean,
  resolveArchiveFile: (entryId: string) => string | undefined,
): SearchDocument | null {
  if (!active) return null;
  // compact_context 是每次提交都写一条的固定引言（外加续接说明），不是被折叠的内容：
  // 进索引后每次压缩都会多出几份几乎相同的文档，靠新鲜度挤占 topK，把真正承载需求的
  // 原始条目顶下去。折叠过的正文由 summary 与归档条目代表。
  if (entry.type === "compact_context") return null;
  if (entry.apiRole === null) return null;
  const text = entryText(entry);
  if (text === null || text.length === 0) return null;
  // topic 是模型给的「这段在谈什么」，只在检索里当关键词用，不进正文（正文要逐字节稳定）。
  const topic = entry.type === "summary" ? entry.meta?.["topic"] : undefined;
  const searchable = typeof topic === "string" && topic.length > 0 ? `${topic}\n${text}` : text;
  return {
    id: entry.id,
    kind: entry.type === "summary" ? "summary" : "entry",
    text: searchable,
    turnIndex: entry.turnIndex,
    timestamp: entry.timestamp,
    ...(entry.type === "summary" ? { blockId: entry.meta?.["checkpointId"] as string | undefined } : {}),
    ...(entry.archived ? { archiveFile: resolveArchiveFile(entry.id) } : {}),
  };
}

export interface CachedSearchDocument {
  // 条目对象本身当身份：appendMany/patchFlags 都产出新对象，原地改内容不算变化。
  readonly entry: LogEntry;
  readonly document: SearchDocument | null;
  // 摘要可能因为被更晚的摘要覆盖而退出索引，条目没变这份状态也可能变。
  readonly active: boolean;
  readonly signature: string;
}

export interface SearchDocumentCache {
  readonly byId: Map<string, CachedSearchDocument>;
}

/**
 * 把日志组装成可检索文档。两类来源：
 * - summary：只收活跃摘要。已被更晚摘要覆盖的旧摘要不进索引，否则同一条需求会重复占满
 *   topK，把承载它的原始条目挤下去。
 * - entry：所有带文本消息正文的条目，含已归档的原条目（这就是压缩后仍能召回需求的依据）。
 * 传入 cache 时按条目对象复用上次算出的文档，只重算新增/替换的条目。
 */
export function buildSearchDocuments(
  entries: readonly LogEntry[],
  checkpoints: readonly CheckpointRecord[] = [],
  archiveDir?: string,
  cache?: SearchDocumentCache,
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
  // 归档文件名的解析依赖 checkpoint 集合，集合一变所有缓存文档都作废。
  const signature = `${archiveDir ?? ""}|${checkpoints.map((checkpoint) => checkpoint.checkpointId).join(",")}`;

  const documents: SearchDocument[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const active = !isSummary(entry) || activeSummaryIds.has(entry.id);
    const cached = cache?.byId.get(entry.id);
    let document: SearchDocument | null;
    if (cached !== undefined && cached.entry === entry && cached.active === active && cached.signature === signature) {
      document = cached.document;
    } else {
      document = toSearchDocument(entry, active, resolveArchiveFile);
      cache?.byId.set(entry.id, { entry, document, active, signature });
    }
    seen.add(entry.id);
    if (document !== null) documents.push(document);
  }
  if (cache !== undefined) {
    // 日志只追加不删除，但 replace() 会整体换掉条目集合，残留的键必须清掉。
    for (const id of [...cache.byId.keys()]) {
      if (!seen.has(id)) cache.byId.delete(id);
    }
  }
  return documents;
}

// 折叠文本缓存的默认字符预算：命中要求整份语料装得下（检索会遍历全部文档，
// 半份缓存每次都得重算没命中的那些），所以给到 2M 字符就够覆盖中小会话；
// 更大的会话拿不到缓存，但也不会留下没用的副本。
const DEFAULT_MAX_FOLDED_CHARS = 2_000_000;

export interface ContextSearchProviderDeps {
  // 只读视图。带 revision 时按 revision 复用上次组装的文档与折叠文本；不带时每次重算。
  log: { entries: readonly LogEntry[]; readonly revision?: number };
  store?: { readCheckpoints(): Promise<readonly CheckpointRecord[]> };
  // 归档目录；给出时 archiveFile 为绝对路径，否则为归档文件名。
  archiveDir?: string;
  // 折叠文本缓存的字符预算；0 关闭缓存。缓存只是加速，丢了结果照样正确。
  maxFoldedChars?: number;
}

export function createContextSearchProvider(deps: ContextSearchProviderDeps): SearchProvider {
  const cache: SearchDocumentCache = { byId: new Map() };
  const folded = new Map<string, { document: SearchDocument; text: string; chars: number }>();
  const maxFoldedChars = deps.maxFoldedChars ?? DEFAULT_MAX_FOLDED_CHARS;
  let foldedChars = 0;
  let cachedRevision: number | undefined;
  let documents: SearchDocument[] = [];
  let foldingDisabled = false;

  // LRU：命中移到队尾，超预算从队首淘汰；一旦有文档放不下就整份停用——
  // 检索会遍历全部文档，半份缓存每次都得重算没命中的那些，等于白占内存。
  const foldedText = (document: SearchDocument): string => {
    const known = folded.get(document.id);
    if (known !== undefined && known.document === document) {
      folded.delete(document.id);
      folded.set(document.id, known);
      return known.text;
    }
    if (known !== undefined) {
      foldedChars -= known.chars;
      folded.delete(document.id);
    }
    const text = document.text.toLowerCase();
    if (maxFoldedChars > 0 && !foldingDisabled) {
      if (foldedChars + text.length > maxFoldedChars) {
        folded.clear();
        foldedChars = 0;
        foldingDisabled = true;
      } else {
        folded.set(document.id, { document, text, chars: text.length });
        foldedChars += text.length;
      }
    }
    return text;
  };

  return {
    async search(query: string, limit: number): Promise<readonly SearchDocument[]> {
      const revision = deps.log.revision;
      if (revision === undefined || revision !== cachedRevision) {
        const checkpoints = deps.store ? await deps.store.readCheckpoints() : [];
        // 拿不到 revision 就不知道日志变没变，只能每次重算（也就放弃了复用）：
        // 原地改条目内容的调用方仍然看到新结果。
        const reusable = revision === undefined ? undefined : cache;
        documents = buildSearchDocuments(deps.log.entries, checkpoints, deps.archiveDir, reusable);
        cachedRevision = revision;
      }
      return rankSearchDocuments(documents, query, limit, { foldedText: foldedText }).map((hit) => hit.document);
    },
  };
}
