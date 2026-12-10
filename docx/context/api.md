# Context API 设计

> 本文档给出 `src/context/` 的模块边界与 TypeScript 接口；实现时按签名落地，变更需同步本文件。
> 状态：draft。data 层失败统一用 `DataResult`（`status`/`code`），throw 层用 `SystemError`；不抛裸异常。

## 1. 模块与依赖方向

```
entry          —— 类型、工厂、ID/ref 分配
  ↑
log            —— 内存条目 + 索引 + 持久化钩子
  ↑
window         —— 活动窗口与覆盖展开
  ↑
projection     —— LogEntry[] → InternalMessage[]
  ↑
provider adapter —— InternalMessage → wire（不在 context 内）

manager         —— 预算计算（被 compact/flow 使用）
compact         —— 摘要阶段、校验、提交（compact/{types,threshold,flow}.ts）
storage         —— JSONL / archive / meta（被 log 与 compact/flow 使用）
search          —— 压缩历史检索（summary + 归档 → SearchDocument，被 search_context 使用）
events          —— 对外事件（被 session/TUI 消费）
```

禁止反向依赖：`entry` 不得 import log/manager；`storage` 不得 import projection。

## 2. 共享约定

```ts
// 不引入品牌类型；用类型别名 + 文档约束，避免实现期摩擦。
export type EntryId = string;   // "<prefix>-<NNN>"
export type MsgRef = string;    // "mNNNNN"
export type ContextId = string; // "§xxxx§"

// 错误码的唯一来源：src/error/base.ts。
//   DataCode   — 以值返回的失败：上下文子系统、工具执行器、调度入口（ToolUnknown、ToolInvalidArguments、ReadFileNotFound、BashNonzeroExit、…）
//   SystemCode — throw 层：只剩配置错误与调度器不变量（ToolConfigError、ToolDispatchInvariant）
// 成员名 == 字符串值；下文出现的 `DataCode.X` / `SystemCode.X` 均指该文件的枚举成员。
```

约定：

- 所有异步 API 返回 `Promise`；data 层失败以 `DataResult`（`status: "error"` + `code`）表达，错误码来自 `src/error/base.ts` 的 `DataCode`。
- 所有公开方法不得修改传入数组/对象（copy-on-write）。
- 同步方法可以抛 `SystemError`（仅限参数校验）；data 层失败用 `return err(...)`。

## 3. entry 模块

### 3.1 类型与工厂

```ts
// src/context/entry/types.ts
export type EntryType = /* 见 data-model.md §3 */;
export interface LogEntry<T extends EntryType = EntryType> { /* 见 data-model.md §2 */ }
export type NewLogEntry<T extends EntryType = EntryType> =
  Omit<LogEntry<T>, "id" | "timestamp"> & { timestamp?: number };

// src/context/entry/factories.ts
export function createSystemPrompt(id: string, text: string): LogEntry<"system_prompt">;
export function createUserMessage(
  id: string, turnIndex: number, text: string,
  opts?: { contextId?: ContextId; msgRef?: MsgRef; tuiVisible?: boolean },
): LogEntry<"user_message">;
export function createAssistantText(
  id: string, turnIndex: number, roundIndex: number, text: string,
): LogEntry<"assistant_text">;
export function createReasoning(
  id: string, turnIndex: number, roundIndex: number, text: string,
  artifact?: ThinkingArtifact,
): LogEntry<"reasoning">;
export function createToolCall(
  id: string, turnIndex: number, roundIndex: number,
  call: { id: string; name: string; arguments: unknown; rawArguments?: string; parseError?: string },
): LogEntry<"tool_call">;
export function createToolResult(
  id: string, turnIndex: number, roundIndex: number,
  result: { toolCallId: string; toolName: string; content: string; isError?: boolean;
            toolSummary?: string; contentBlocks?: ToolContentBlock[] },
): LogEntry<"tool_result">;
export function createCompactMarker(
  id: string, turnIndex: number,
  markerType: "plan_advance" | "auto_compact" | "context_reset",
): LogEntry<"compact_marker">;
export function createCompactContext(
  id: string, turnIndex: number, checkpointId: string, text: string,
): LogEntry<"compact_context">;
export function createSummary(
  id: string, turnIndex: number, checkpointId: string, text: string,
  coveredEntryIds: readonly string[], coveredRefs: readonly string[], summaryDepth: number,
  topic?: string,   // → meta.topic，只服务检索；不进 content（正文须逐字节稳定）
): LogEntry<"summary">;
export function createTokenUpdate(
  id: string, turnIndex: number, usage: {
    inputTokens: number; outputTokens: number;
    cacheReadTokens?: number; cacheWriteTokens?: number; contextTokens?: number;
    source: "usage" | "estimate";
  },
): LogEntry<"token_update">;
export function createStatus(
  id: string, turnIndex: number, level: "info" | "warn" | "error", message: string,
): LogEntry<"status">;
export function createError(
  id: string, turnIndex: number, code: DataCode, message: string, cause?: unknown,
): LogEntry<"error">;
```

工厂只负责形状与默认值（`timestamp = Date.now()`、`apiRole` 按类型、`tuiVisible/displayKind/display` 默认），不写日志、不分配 ID。

### 3.2 分配器

```ts
// src/context/entry/ids.ts
export class LogIdAllocator {
  next(type: EntryType): EntryId;                  // "user-001"
  restoreFrom(entries: readonly LogEntry[]): void; // 重置后按最大序号恢复
  mergeFrom(entries: readonly LogEntry[]): void;   // 只向上合并
  snapshotCounters(): Record<string, number>;      // meta.json
  restoreCounters(counters: Record<string, number> | undefined): void;
  getCounter(type: EntryType): number;
}

// src/context/entry/refs.ts
export class RefAllocator {
  next(): MsgRef;                                  // "m00001"
  restoreFrom(entries: readonly LogEntry[]): void; // 扫描 meta.msgRef
  snapshotCounters(): number;
  restoreCounters(counter: number | undefined): void;
}
```

语义：`next()` 返回后计数器立即递增；`restoreFrom` 只重置、`mergeFrom/restoreCounters` 只向上合并；计数器必须持久化（I-1/I-2）。

## 4. log 模块

```ts
// src/context/log.ts
export interface ContextLogOptions {
  shouldPersist?: (entry: LogEntry) => boolean;
  prepareForPersistence?: (entry: LogEntry) => LogEntry | null;
}

export interface ContextLog {
  append(entry: NewLogEntry): LogEntry;
  appendMany(entries: readonly NewLogEntry[]): readonly LogEntry[];
  commitCompaction(commit: CompactionCommit): Promise<readonly LogEntry[]>; // 一次 append 写完折叠+提交点
  replace(source: ContextReplaceSource): void;      // 加载/恢复
  rewind(fromEntryId: string): void;                // 写 truncate 记录
  patchFlags(ids: readonly string[], flags: EntryFlags): void; // 批量改 archived/discarded
  get(id: string): LogEntry | undefined;
  readonly entries: readonly LogEntry[];
  readonly revision: number;
  readonly lastSeq: number;                         // 记录层序号，含 patch/truncate/checkpoint
  subscribe(listener: () => void): () => void;
  flush(): Promise<void>;
  readonly ids: LogIdAllocator;
  readonly refs: RefAllocator;
}

// 一次压缩提交：折叠产物、归档标记与提交点必须同生共死（I-5/I-19）。
export interface CompactionCommit {
  entries: readonly NewLogEntry[];
  archivedIds: readonly string[];
  checkpoint: CheckpointRecord;
}

export class JsonlContextLog implements ContextLog {
  constructor(store: ContextStore, options?: ContextLogOptions);
}
```

语义：

- `append` 分配 id/msgRef（若 `apiRole !== null` 且未指定），写内存，排队持久化；返回带 id 的 entry。
- `appendMany` 按数组顺序原子地分配与入队；任一校验失败则整批拒绝（不部分写入）。
- `commitCompaction` 在 `writer` 内先 `drain()`，再把 upsert+patch+checkpoint 拼成**同一个** `store.append` 批；落盘成功后才改内存。写失败时内存与待写队列都不变，等于这次折叠从未发生（I-19）。
- `replace` 清空索引与待写队列（用于加载）；不触发持久化；存在未落盘记录或在飞写时拒绝执行。
- `rewind(fromEntryId)`：地址之前（含）保留，之后条目逻辑删除；写 `truncate` 记录；**不回收 id**。
- `get` 使用惰性 `Map` 索引；`rewind`/`replace` 后失效重建。
- `revision` 每次变更 +1；`subscribe` 在变更提交后同步调用监听器（监听器内不得再 append，否则抛错）。
- `flush` 等待待写队列落盘；session 结束前必须调用。

错误：`DataCode.ContextLogCorrupt`（加载时无法解析）、`DataCode.ContextProjectionInvalid` 不在此层。

## 5. window 模块

```ts
// src/context/window.ts
export interface ActiveContextView {
  startIndex: number;                 // 窗口起点（entries 下标）
  visible: LogEntry[];                // 去覆盖、去丢弃后的条目
  summaries: LogEntry[];              // 要投影的 summary，按追加顺序
  covered: ReadonlySet<string>;       // 被覆盖的 entry id
}

export function findActiveWindowStart(entries: readonly LogEntry[]): number;
export function buildActiveContextView(entries: readonly LogEntry[]): ActiveContextView;

export interface FoldCandidateOptions {
  preserveRecentMessages?: number;
  preserveRecentTokens?: number;
  protectedTools?: readonly string[];
  estimator?: TokenEstimator;
}

export const DEFAULT_PRESERVE_RECENT_MESSAGES = 20;

export function selectFoldableEntries(
  entries: readonly LogEntry[],
  options?: FoldCandidateOptions,
): LogEntry[];
```

语义：

- `findActiveWindowStart` / `buildActiveContextView`：纯函数；覆盖展开按 data-model §7.3；`summaries` 只含 live 且未被丢弃的 summary；不修改入参。
- `buildActiveContextView().visible` 是「哪些条目可投影」的唯一定义（I-13）：`archived` 一律不可见（正文是否仍在都一样），`discarded` 与 `compact_marker` 也不可见。
- `selectFoldableEntries` 是「哪些条目可折叠」的唯一定义（I-13）：取活动窗口内的 API 可见条目 → 剔 `system_prompt`/`compact_context` → 剔 protectedTools → 保留最近 N 条消息与最近 M token → **把切点对齐到 turn 组边界**。压缩流与检索都只用它，避免两处判定漂移。

### 5.1 turn 原子性

最后一个步骤由内部函数 `withdrawSplitTurns` 完成，语义是「切点不能落在一个 turn 中间」：

```ts
// 内部：一个 turn 的成员一旦有留在可见侧的，已入选的那一半就退回窗口。
function computeTurnGroups(entries: readonly LogEntry[]): string[][];
function withdrawSplitTurns(candidates: readonly LogEntry[], entries: readonly LogEntry[]): LogEntry[];
```

- turn 的定义：一段相邻的 `reasoning` run + 紧随的 `assistant_text`/`tool_call` burst + 这些调用按 `toolCallId` 配对的全部 `tool_result`。理由是两个 provider 约束——严格回显 thinking 的 provider 会拒绝「缺 reasoning 的 assistant 工具轮次」，OpenAI wire 会拒绝「call 已消失的 result」。
- 配对按 `callId` **跨距离**解析（并行调用的结果可以任意交错），不是相邻扫描。
- 判定方向是**退回**而非扩张：已入选的那一半退回窗口，整组留在可见侧。扩张会把最近保留区、乃至进行中的当前 turn 一并折进历史，那是调用方显式要求保留的内容；两侧代价不对称。
- 只裁决当前可见的成员：已被 block 覆盖的成员本来就不在窗口里，不构成「切分」（对照 billion-context `computeIntegrityWithdrawals` 的 `invisibleIds`）。
- 整组都在候选侧时照常折叠——原子性不会让压缩失效。

## 6. projection 模块

```ts
// src/context/projection/api.ts
export type InternalMessage = Record<string, unknown>;

export interface ApiProjectionOptions {
  systemPrompt?: string;
  resolveImageRef?: (refPath: string) => { data: string; mediaType: string } | null;
  requiresAlternatingRoles?: boolean;
  enforceToolCallProtocol?: boolean;
  ephemeralTail?: string;
  estimator?: TokenEstimator;
}

export interface ProjectionResult {
  messages: InternalMessage[];
  stablePrefixEnd: number;   // 最后一个 user/tool_result 的下标；无则 -1
  estimatedTokens: number;
}

export function projectToApiMessages(
  entries: readonly LogEntry[],
  options?: ApiProjectionOptions,
): ProjectionResult;
```

语义：见 pipeline.md；`enforceToolCallProtocol` 仅在显式 true 时抛 `DataCode.ContextProjectionInvalid`，且**两个方向都查**——「缺失 tool_result 的轮次不在尾部」与「孤立 tool_result 没有对应 tool_call」；`ephemeralTail` 追加为最后一条 user 并标记 `_ephemeral_tail`，不写入日志。

错误：`DataCode.ContextProjectionInvalid`（协议违规/未知 transport）。

## 7. token 模块

```ts
// src/context/token.ts
export interface TokenEstimator {
  countText(text: string): number;
  estimateEntry(entry: LogEntry): number;
  estimateMessages(messages: readonly InternalMessage[]): number;
}

export const defaultTokenEstimator: TokenEstimator;   // 字符数/4 上取整
export function createTokenEstimator(countText?: (text: string) => number): TokenEstimator;
```

语义：

- 默认估算仅用于“没有 usage 时”的保守判断；一旦拿到 provider usage，以 usage 为准（`tokenCountSource: "usage"`）。
- `estimateEntry` 按类型序列化：文本直接计；tool_call 计 JSON 字符串；tool_result 计 content（+contentBlocks 的固定开销）。
- 估算值不得低于实际 usage 的 70%（校准环记录偏差；偏差过大时改用 1 token ≈ 3.5 字符）。

## 8. manager 模块

```ts
// src/context/manager.ts
export interface ModelBudgetConfig {
  context_length?: number;
  max_output_tokens?: number;
}

export interface ContextManagerDeps {
  getModelConfig(): ModelBudgetConfig;
  getBudgetPercent(): number;      // 1–100
  getBudgetMode?(): "effective" | "full";
}

export interface ContextBudgetInfo {
  fullContext: boolean;
  effectiveContextLength: number;
  budget: number;
}

export interface CompactCheck {
  compactNeeded: boolean;
  scenario: "before_turn" | "mid_turn";
}

export class ContextManager {
  constructor(deps: ContextManagerDeps);
  setBudgetPercent(percent: number): void;
  setBudgetMode(mode: "effective" | "full"): void;
  budgetInfo(): ContextBudgetInfo;                // 非法时抛 DataCode.ContextBudgetInvalid
  buildCompactCheck(): (inputTokens: number, outputTokens: number, hasToolCalls: boolean) => CompactCheck;
}
```

语义：`buildCompactCheck` 返回闭包；`hasToolCalls === false` 时不触发 mid_turn；分带规则（低压不压 / 高压看收益 / 紧急不看）与 `CompactFlow` 共用 `resolvePressureBand`，见 compaction.md §1.3。

## 9. compact 模块

```ts
// src/context/compact/flow.ts
export type CompactOrigin = "auto" | "manual" | "before_turn" | "mid_turn";

export interface CompactDeps {
  log: ContextLog;
  store: ContextStore;
  manager: ContextManager;
  summarize: SummarizeFn;
  thresholds?: Partial<CompactThresholds>;
  events?: ContextEmitter;
  tokenEstimator?: TokenEstimator;
  preserveRecentMessages?: number;
  preserveRecentTokens?: number;
  protectedTools?: readonly string[];
}

export type CompactResult =
  | { status: "committed"; checkpointId: string; compactIndex: number; coveredEntries: number; summaryEntries: number; postTokens: number }
  | { status: "skipped"; reason: "already_running" | "below_threshold" | "no_candidates" | "turn_limit" | "low_benefit" | "range_too_small" }
  | { status: "failed"; error: DataResult<string> };

export class CompactFlow {
  constructor(deps: CompactDeps);
  run(origin: CompactOrigin): Promise<CompactResult>;
}

// src/context/compact/types.ts
export interface CompactRange {
  index: number;                      // 在整个候选序列里的序号（分批调用时用它对回原 range）
  startEntryId: string;
  endEntryId: string;
  entryIds: readonly string[];
  text: string;
  tokenEstimate: number;
}

export interface SummarizeRequest {
  rangeOffset: number;                // 本批第一个 range 的序号；SummarizeRange.rangeIndex 相对本批
  ranges: readonly CompactRange[];
  turnIndex: number;
  maxSummaryChars: number;
}
```

语义：见 compaction.md；`run` 内部维护状态机与每 turn 计数；重入返回 `skipped`。
`skipped` 的四种门槛原因各有明确边界：`below_threshold` = 落在低压带；`turn_limit` = 本 turn 自动压缩次数已达
`maxAutoPerTurn`（**两个带都受限**）；`low_benefit` = 高压带下回收量不足 `max(5000, 1% × budget)`
（先按候选上限预判，真正调用摘要后再复核），此分支零副作用（不写归档、不写 checkpoint、日志无变化）；
`range_too_small` = manual 的候选正文合计不足 `minRangeChars`（对齐 billion-context 的 `compress.minCompressRange`），
只作用于 manual：高压带已有收益门槛，紧急带必须能就地压缩。

## 10. storage 模块

```ts
// src/context/storage/types.ts
export type JsonlRecord =
  | { v: 1; seq: number; op: "upsert"; ts: number; entry: LogEntry }
  | { v: 1; seq: number; op: "patch"; ids: string[]; flags: { archived?: boolean; discarded?: boolean } }
  | { v: 1; seq: number; op: "truncate"; fromEntryId: string }
  | { v: 1; seq: number; op: "checkpoint"; checkpoint: CheckpointRecord };

export interface CheckpointRecord {
  checkpointId: string;
  archiveFile: string;
  archiveIndexFile: string;
  compactIndex: number;
  scenario: "auto" | "manual" | "before_turn" | "mid_turn";
  markerId: string;
  contextId: string;
}

export interface MetaCounters {
  version: 1;
  sessionId: string;
  lastSeq: number;
  lastCheckpointId: string | null;
  counters: { entry: Record<string, number>; ref: number };
  createdAt: number;
  updatedAt: number;
}

// src/context/storage/types.ts
export interface SessionMarker {
  version: 1;
  sessionId: string;
  createdAt: number;
}

// src/context/storage/store.ts
export interface ContextStore {
  append(records: readonly JsonlRecord[]): Promise<void>;
  readSnapshot(): Promise<ContextSnapshot>;      // 一次读完并重放
  readAll(): AsyncIterable<LogEntry>;            // 委托 readSnapshot，逐条产出
  readCheckpoints(): Promise<readonly CheckpointRecord[]>;
  writeArchive(checkpointId: string, entries: readonly LogEntry[]): Promise<{ recordCount: number }>;
  readArchive(checkpointId: string): Promise<readonly LogEntry[] | null>;  // 缺失返回 null
  readMeta(): Promise<MetaCounters | null>;      // 诊断缓存，任何异常都返回 null
  writeMeta(meta: MetaCounters): Promise<void>;
  readSession(): Promise<SessionMarker | null>;   // 缺失返回 null，内容非法抛 DataCode.ContextLogCorrupt
  writeSession(marker: SessionMarker): Promise<void>;
}

export class JsonlContextStore implements ContextStore {
  constructor(directory: string);   // ~/.sf/sessions/<id>/context
}

// src/context/storage/serial.ts
export class SerialRunner {
  get busy(): boolean;                              // 有任务未结束（含排队与在飞）
  run<T>(task: () => Promise<T>): Promise<T>;       // 排队执行；失败不毒化后续
  idle(): Promise<void>;                            // 等到当前链结束（不 reject）
}

// src/context/storage/lock.ts
export interface LockOwner { version: 1; pid: number; host: string; sessionId: string; acquiredAt: number }
export interface DirectoryLockOptions { heartbeatMs?: number; staleMs?: number; acquireTimeoutMs?: number }
export class DirectoryLock {
  static acquire(directory: string, options?: DirectoryLockOptions): Promise<DirectoryLock>;
  readonly path: string;                            // <directory>/.lock
  release(): Promise<void>;
}

// src/context/storage/fsretry.ts
export function retryTransient<T>(describe: string, attempt: (index: number) => Promise<T>): Promise<T>;

// src/context/storage/atomic.ts
export const ignoreAsyncError: () => void;
export function writeAtomicDurable(filePath: string, payload: string): Promise<void>;
```

语义：

- `append` 串行化；单次 append 最多一个 checkpoint，且 checkpoint 必须是最后一条记录。
- 写入走 `writeAtomicDurable`（temp → fsync → rename）与 `appendDurable`（截掉崩溃残行 → 定长写 → fsync，失败先 `truncate` 回起点），瞬态错误按 `min(50ms·2^i, 1600ms)` 退避重试；两条路径共用 `retryTransient` 骨架（I-11/I-12）。
- `SerialRunner` 是写入顺序的唯一实现：`log.ts` 的 `writer` 与 `jsonl.ts` 的 `queue` 各持一个实例（后者由 `append`/`writeArchive`/`writeMeta` 共用），`busy` 在返回给调用方的 promise 上递减，与 `await` 返回严格同步（I-16）。
- `readSnapshot` 边读边重放 upsert/patch/truncate/checkpoint（不先攒 records 数组）；`lastSeq` 取自记录本身而非条目数量。
- `readAll` 按 seq 顺序产出；遇到坏行抛 `DataCode.ContextLogCorrupt`（只容忍最后一行的截断，忽略并记 warning）。
- `writeArchive` 写 `.jsonl` 与 `.meta.json` 两个文件，均 temp+fsync+rename；失败抛 `DataCode.CompactArchiveRequired`。
- `readArchive` 归档缺失返回 `null`（交给加载期按坏 checkpoint 处理，I-9）。
- `readMeta`/`writeMeta` 只服务诊断；恢复不依赖 meta（seq 与计数器从日志重放）。
- `readSession`/`writeSession` 记目录归属（I-17）：缺失即「首次装载」，内容非法（`version !== 1` 或 `sessionId` 非字符串）按损坏报错。
- `DirectoryLock` 用 `mkdir(<dir>/.lock, { recursive: false })` 原子获取（`recursive: true` 会把 `EEXIST` 吞掉），`owner.json` 记 pid/host/sessionId，心跳 `utimes` 续租；同 host 的死 pid 立即接管，其余等 `staleMs`（I-18）。超时抛 `DataCode.ContextLockHeld`。
- 读取是流式的：`readRecords()` 是 `AsyncGenerator<JsonlRecord>`，边读边解析并在 `finally` 关闭 reader/stream；中间坏行带行号抛错，只有末行允许截断。
- 完整取舍见 [durability.md](./durability.md) §1。

## 11. events 模块

```ts
// src/context/events.ts
export type ContextEvent =
  | { type: "log_changed"; revision: number }
  | { type: "compact_start"; origin: CompactOrigin }
  | { type: "compact_commit"; checkpointId: string; compactIndex: number; coveredEntries: number; summaryEntries: number; postTokens: number }
  | { type: "compact_failed"; origin: CompactOrigin; error: DataResult<string> }
  | { type: "compact_skipped"; origin: CompactOrigin; reason: string };

export class ContextEmitter {
  emit(event: ContextEvent): void;
  subscribe(listener: (event: ContextEvent) => void): () => void;
}
```

顺序保证：`compact_start` → `compact_commit` / `compact_failed` / `compact_skipped`；`log_changed` 在日志变更后发出；监听器异常被隔离，不影响主流程。

## 12. search 模块

```ts
// src/context/search.ts
export interface SearchDocument {
  id: string;
  kind: "summary" | "entry";
  text: string;
  turnIndex: number;
  timestamp: number;
  blockId?: string;
  archiveFile?: string;
}

export interface SearchProvider {
  search(query: string, limit: number): Promise<readonly SearchDocument[]>;
}

export interface SearchHit {
  document: SearchDocument;
  score: number;
}

export interface RankSearchOptions {
  foldedText?: (document: SearchDocument) => string;
}

export function rankSearchDocuments(
  documents: readonly SearchDocument[],
  query: string,
  limit: number,
  options?: RankSearchOptions,
): SearchHit[];

export function buildExcerpt(text: string, query: string, maxChars?: number): string;

export interface CachedSearchDocument {
  entry: LogEntry;
  document: SearchDocument | null;
  active: boolean;
  signature: string;
}

export interface SearchDocumentCache {
  byId: Map<string, CachedSearchDocument>;
}

export function buildSearchDocuments(
  entries: readonly LogEntry[],
  checkpoints?: readonly CheckpointRecord[],
  archiveDir?: string,
  cache?: SearchDocumentCache,
): SearchDocument[];

export function createContextSearchProvider(deps: {
  log: { entries: readonly LogEntry[]; readonly revision?: number };
  store?: { readCheckpoints(): Promise<readonly CheckpointRecord[]> };
  archiveDir?: string;
  maxFoldedChars?: number;
}): SearchProvider;
```

语义：

- `query` 去首尾空白后大小写不敏感；整句命中 ×5，按空白切分的 token 命中 ×1；单文档命中计数上限 20，避免长文占满分数。
- 分数降序 → `timestamp` 降序 → `id` 升序；过滤 score=0；`limit` 由调用方夹取到 [1,50]。
- `buildExcerpt` 折叠空白；原文不超过 `maxChars` 时原样返回；否则以首个命中为中点取 120 字符窗口，越界补 `…` 并为省略号预留预算，最终长度 ≤ `maxChars`（默认 300）。
- `buildSearchDocuments` 是「哪些内容可检索」的唯一定义（I-13）：summary 只收活跃的，entry 收全部有正文的（含已归档）；`archiveFile` 由摘要的覆盖范围反推（见 data-model §12）。
- 大小写折叠按需发生：查询里没有 ASCII 字母（纯 CJK）时整轮跳过；文档里没有大写字母时直接用原文。因此 `RankSearchOptions.foldedText` 只在小写副本真正能省下来时才被调用。
- `buildSearchDocuments` 的 `cache` 按「条目对象身份 + 活跃性 + `signature`」复用文档对象；`signature` 是 `archiveDir` 与 checkpoint 集合的拼接（归档文件名解析依赖它），集合一变全量作废；循环结束时清掉不再出现的 id。原地修改条目内容**不算**变化。
- `createContextSearchProvider` 在 `deps.log.revision` 可用时按 revision 复用文档（同 revision 的第二次检索不重组）；`revision` 缺省则每次重算，等价于无缓存。折叠副本走有界 LRU（`maxFoldedChars` 默认 2_000_000 字符），一旦有文档放不下就整份停用并清空——检索会遍历全部文档，半份缓存每次都得重算没命中的那些。

工具契约（定义在 `src/tools/regtools.ts` 的 `SearchContext`，执行器在 `src/tools/search_context.ts`）：

- name `search_context`；input `{ query: string; limit?: integer 1..50 }`，默认 10。
- 数据来自 `ToolContext.searchContext?: SearchProvider`，由 session 在上下文存储落地后注入；未注入返回 `DataCode.SearchContextUnavailable`。
- 成功文本：`Found N matches in compressed context for "<query>".`，随后每条 `N. [summary|entry] <id> (turn T[, block B]) — <摘录>`，entry 另带 `source: <archiveFile>`；无命中为 `No matches in compressed context for "<query>".`（成功）。
- meta：`{ query, limit, matches: [{ id, kind, score, turnIndex, blockId?, archiveFile? }] }`。
- 只读、无写入副作用；错误码见 §14。

## 13. 命令面

### /compact

```text
Compaction committed: cp-001 (3 ranges, 12,480 → 1,905 tokens)
```

失败/跳过：

```text
Compaction failed: CompactContinuationInvalid: continuation is 120 chars (< 200).
Compaction skipped: already_running / below_threshold / no_candidates.
```

### /context

参考 billion-context 的状态报告格式：

```text
Context: 42,318 / 168,000 tokens (25%)   [usage]
Budget: 168,000 (effective 200,000 - 32,000 output)
Active blocks: 2
  cp-001 | 14 messages | "build fix"  | 12,480 → 1,205 tok | age 3 turns
  cp-002 | 9 messages  | "tests"      |  3,801 →   700 tok | age 1 turn
Log: 1,245 entries | revision 88 | last checkpoint cp-002
```

规则：`[usage]`/`[estimate]` 标注来源；只列 active 摘要；年龄按 turn 计。

命令层的数据来源是 `ContextSession.report()`（纯数据，不含格式化）：

```ts
// src/context/session.ts
export interface ContextReport {
  totalTokens: number;                        // 最后一条 token_update 的 input+output
  tokenSource: "usage" | "estimate" | "none";
  budget: number;                             // 不可算时为 0
  activeBlocks: readonly { checkpointId: string; coveredEntries: number }[];
  logEntries: number;
  revision: number;
  lastCheckpointId: string | null;
}
```

## 13.1 会话装配（session 模块）

```ts
// src/context/session.ts
export type DiscardedCheckpointReason =
  | "archive_missing" | "checkpoint_missing" | "index_mismatch"
  | "marker_missing" | "summary_missing" | "coverage_unknown";

export interface DiscardedCheckpoint {
  checkpointId: string;
  reason: DiscardedCheckpointReason;
  restoredEntries: number;
}

export interface LoadContextResult {
  entries: readonly LogEntry[];
  lastSeq: number;
  checkpoints: readonly CheckpointRecord[];   // 校验通过的
  discarded: readonly DiscardedCheckpoint[];
  warnings: readonly string[];
}

export interface ContextSessionOptions {
  directory: string;
  summarize: SummarizeFn;
  budget: ContextManagerDeps;
  sessionId?: string;                         // 写入 session.json 的归属标记；缺省 "unknown"
  thresholds?: Partial<CompactThresholds>;
  events?: ContextEmitter;
  preserveRecentMessages?: number;
  preserveRecentTokens?: number;
  protectedTools?: readonly string[];
  store?: ContextStore;                       // 注入替换实现（测试用）
  archiveDir?: string;                        // archiveFile 的解析基准
  lock?: boolean;                             // 是否加目录锁；缺省在未注入 store 时为 true
  lockOptions?: DirectoryLockOptions;
  lockDirectory?: string;                     // 缺省与 directory 相同
}

export function defaultContextDirectory(sessionId: string): string;   // 非法 id 抛 DataCode.ContextSessionInvalid

export class ContextSession {
  readonly store: ContextStore;
  readonly log: JsonlContextLog;
  readonly manager: ContextManager;
  readonly flow: CompactFlow;
  readonly searchProvider: SearchProvider;
  load(): Promise<LoadContextResult>;          // 先加锁，再校验归属标记，再校验 checkpoint
  toolContext(workspaceRoot: string, extra?: Omit<ToolContext, "workspaceRoot" | "searchContext">): ToolContext;
  compact(origin?: CompactOrigin): Promise<CompactResult>;   // 提交后补一条估算用量的 token_update
  project(options?: ProjectOptions): ContextProjection;
  recordUsage(usage: Omit<TokenUpdateContent, "source"> & { source?: "usage" | "estimate" }): LogEntry<"token_update">;
  flush(): Promise<void>;
  writeMeta(): Promise<void>;
  close(): Promise<void>;                      // 先 flush 再放锁
  report(): ContextReport;
}

export interface ProjectOptions extends Omit<ApiProjectionOptions, "estimator"> {
  truncate?: boolean;      // 紧急带兜底裁剪；默认开启，关掉用于对照
  totalTokens?: number;    // 比较口径；缺省取最近一次 token_update，再退回投影估算
}

export interface ContextProjection extends ProjectionResult {
  truncatedCount: number;
  savedTokens: number;
}

export function openContextSession(options: ContextSessionOptions): ContextSession;
```

`load()` 的顺序固定：

1. `store.readSnapshot()` 一次读完并重放。
2. 逐条 `validateCheckpoints`：marker 存在且类型对、存在同 checkpointId 的 `compact_context`、summary 非空、覆盖 id 全部在日志里、归档非 null 且 id 集合与覆盖集合**完全相等**。任一不满足即判坏，原因是上表六种之一。
3. `findOrphanFolds` 找出**没有提交点的折叠组**：`compact_context`/`summary` 的 `meta.checkpointId` 不在 checkpoint 记录集合里即整组作废（reason `checkpoint_missing`）；只剩一个 `compact_marker` 时记 `warnings` 并单独丢弃。
4. `log.replace({ entries, lastSeq, counters })`（`directory` 非空是构造前置条件，空串直接抛错）。
5. 坏 checkpoint 与孤儿折叠的 `markerId`/summary/`compact_context` 打 `discarded: true`；被折叠、且**没有被任何存活 checkpoint 覆盖**的原条目打 `archived: false`，让原文回到投影。
6. `flush()`：修复只追加 patch 记录，不改历史行；重载幂等（已 discarded 的 marker 不再重复报）。

`toolContext()` 是工具层唯一的接线点：`src/tools/share/types.ts` 的 `ToolContext.searchContext` 由此注入。

`project()` 是出站消息的唯一入口：投影 + 紧急带兜底。顺序固定——先 `projectToApiMessages`
（真源 → 消息数组），再在用量进入紧急带时 `truncateLargeToolOutputs` 裁剪超长 `tool_result`。
裁剪只作用于返回值：日志与归档保持原文，检索不受影响。`truncate: false` 返回未裁版本，
用于对照与测试。

`writeMeta()` 把计数器快照写进 `meta.json`（`load()` 与每次成功 `compact()` 后各刷一次）。
meta 是诊断缓存：写失败只影响排障，不影响恢复。

## 13.2 truncate 模块（投影层兜底）

```ts
// src/context/projection/truncate.ts
export const TRUNCATION_MARKER = "[truncated for context space]";

export interface TruncateOptions {
  minOutputTokens?: number;      // 默认 1000
  keepPrefixChars?: number;      // 默认 2000
  keepSuffixChars?: number;      // 默认 2000
  protectRecentMessages?: number; // 默认 3
}

export interface TruncateRequest extends TruncateOptions {
  totalTokens: number;
  budget: number;
  emergencyPct: number;
  countText: (text: string) => number;
}

export interface TruncateResult {
  messages: InternalMessage[];
  truncatedCount: number;
  savedTokens: number;
}

export function truncateLargeToolOutputs(
  messages: readonly InternalMessage[],
  request: TruncateRequest,
): TruncateResult;
```

- 门限：`budget <= 0 || totalTokens < emergencyPct * budget` 时原样返回（`messages` 是浅拷贝）。
- 候选：`protectRecentMessages` 之外的 `tool_result`，content 为 string、不含标记、
  `countText(content) >= minOutputTokens`；按 token 降序。
- 裁剪：保留前 `keepPrefixChars` 与后 `keepSuffixChars`，中间插入标记；
  直到用量回到 `emergencyPct * budget * 0.9` 以下或候选耗尽。
- 两条硬约束：替换串必须严格短于原文（否则跳过，标记本身会吃掉节省并改写 prefix-cache
  字节）；代理对不被切开（孤立代理经 `JSON.stringify` 转义后会击穿严格 UTF-8 网关，
  billion-context#816）。
- 纯函数：不改入参，返回新数组，未命中的消息保持原对象引用（prefix-cache 友好）。

## 14. 错误码总表

| 码 | 抛出方 | 触发 | 恢复 |
| --- | --- | --- | --- |
| DataCode.ContextBudgetInvalid | manager | budget ≤ 0 / 缺 context_length | 修配置 |
| DataCode.ContextLogCorrupt | storage/log | 坏行（非末尾截断） | 告警并继续；必要时备份后重建 |
| DataCode.ContextProjectionInvalid | projection | 工具协议缺失/非法 | 中止请求，记录 error |
| DataCode.ContextCheckpointMismatch | storage/load | checkpoint 与 marker/summary/archive 不一致且**无法修复**（修复只追求丢弃坏 checkpoint） | 丢弃 checkpoint 并从日志重建；仅在日志自相矛盾时抛出 |
| DataCode.CompactContinuationInvalid | compact/flow | continuation 不合法 | 重试压缩 |
| DataCode.CompactNoReduction | compact/flow | 完全没有可提交的摘要（整批无产出，或摘要短于 `minSummaryChars` / 长于 `maxSummaryChars`） | 跳过并告警；部分批次缺摘要时按前缀折叠而不是报错 |
| DataCode.CompactUnknown | compact/flow | 摘要阶段抛出非 `DataResult` 的异常 | 包成失败结果，本次不提交 |
| DataCode.CompactWorkspaceLow | compact/flow | 剩余预算 <40% | 调整范围/重试 |
| DataCode.CompactArchiveRequired | compact/flow | archive 写失败 | 中止提交（零副作用） |
| DataCode.ContextSessionInvalid | session | `sessionId` 不匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`（会穿出 sessions 目录） | 修调用方 |
| DataCode.ContextSessionMismatch | session | 目录已属于另一个 session（`session.json` 不符） | 换目录；不做合并猜测 |
| DataCode.ContextLockHeld | lock | 目录被另一个进程持有且未过期（同 host 死 pid 会立即接管） | 等待或确认旧进程已退出 |
| DataCode.SearchContextUnavailable | search_context 工具 | `ToolContext.searchContext` 未注入 | session 启动时注入 provider |
| DataCode.SearchContextFailed | search_context 工具 | provider 抛错或归档不可读 | 告警并继续；不影响主流程 |

`SearchContextUnavailable` / `SearchContextFailed` 同样定义在 `DataCode`（`src/error/base.ts`），不属于上下文专属码。

## 15. 并发与事务规则

| 场景 | 规则 |
| --- | --- |
| 日志写入 | 单 session 单写者；批次顺序由 `log.writer`（`SerialRunner`）串行，同一文件的字节顺序由 `store.queue` 串行 |
| 提交点 | checkpoint 与折叠产物在同一个 `log.commitCompaction()` 批里：先 `drain()` 再写，并发 flush 不会跨过它；写失败时日志零痕迹 |
| 投影 | 只读 `entries` 快照；投影期间不得 commit 压缩（由 session 队列保证） |
| 压缩 | CompactFlow 内部 running 标志；重入返回 `skipped`；分批摘要时只折叠已拿到合格摘要的前缀 |
| 事件 | 只在内存状态提交后发出；监听器同步调用，异常隔离 |
| 存储 | `append` 串行；archive 先于 `log.flush()`；checkpoint 最后追加 |
| 跨进程 | `DirectoryLock` 保证同一目录只有一个进程装载；`session.json` 保证归属唯一 |
| 恢复 | 加载期间不发出事件；加载完成后由 session 发 `log_changed` |

## 16. Phase 1 实现顺序

已落地（Phase 1 核心）：

1. `entry/{types,factories,ids,refs}.ts`
2. `storage/{types,store,jsonl}.ts`（加载/恢复/计数器；原子耐久写、重试、写链恢复、`readSnapshot`、`readArchive`）
3. `log.ts`（内存 + 队列 + 索引；`appendMany` 两阶段原子、`patchFlags` 替换对象、`replace` 按记录 seq 恢复）
4. `window.ts`（活动窗口 + `selectFoldableEntries`）
5. `projection/{api,merge}.ts`（可见性只认 `buildActiveContextView`）
6. `token.ts`
7. `manager.ts`
8. `compact/{types,threshold,flow}.ts`
9. `events.ts`、`index.ts`、`error.ts`
10. `search.ts`（`buildSearchDocuments` + `createContextSearchProvider`）+ `search_context` 工具 + regtools 注册
11. `session.ts`（加载校验/坏 checkpoint 修复、工具上下文注入、`report()`）+ `index.ts` 导出

待接线：`/compact` 与 `/context` 命令、provider adapter、文档投影、rewind/fork、nudge。session 集成已完成到「可装载 + 可检索 + 可压缩」，缺的是把 `ContextSession` 接进 CLI 的会话循环（`src/cli.ts` 目前没有循环）。

测试：`tests/context/{entry,log,storage,pipeline,compact,search,session}.test.ts`（76 例）+ `tests/tools/search_context.test.ts`（7 例）+ `tests/evaluation/*`（含耐久性、缓存稳定性、需求召回）。

## 17. 非目标（API 层）

- 不提供 compress/decompress/acp_status 工具（Phase 2 再评估）；`search_context` 已提供（见 §12）。
- 不提供 HTTP/JSON-RPC 接口；一切在进程内。
- 不提供多 writer / 多客户端并发保证。
