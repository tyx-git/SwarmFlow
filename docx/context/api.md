# Context API 设计

> 本文档给出 `src/context/` 的模块边界与 TypeScript 接口；实现时按签名落地，变更需同步本文件。
> 状态：draft。data 层失败统一用 `ToolsResult`（`status`/`code`），throw 层用 `SystemError`；不抛裸异常。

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

export type ContextErrorCode =
  | "E_CONTEXT_BUDGET_INVALID"
  | "E_CONTEXT_LOG_CORRUPT"
  | "E_CONTEXT_PROJECTION_INVALID"
  | "E_CONTEXT_CHECKPOINT_MISMATCH"
  | "E_COMPACT_CONTINUATION_INVALID"
  | "E_COMPACT_NO_REDUCTION"
  | "E_COMPACT_TURN_LIMIT"
  | "E_COMPACT_WORKSPACE_LOW"
  | "E_COMPACT_ARCHIVE_REQUIRED";
```

约定：

- 所有异步 API 返回 `Promise`；data 层失败以 `ToolsResult`（`status: "error"` + `code`）表达，错误码来自上表或调用方的模块码。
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
export function createSystemPrompt(text: string, id: string): LogEntry<"system_prompt">;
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
  id: string, turnIndex: number, code: string, message: string, cause?: unknown,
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
  replace(entries: readonly LogEntry[]): void;      // 加载/恢复
  rewind(fromEntryId: string): void;                // 写 truncate 记录
  patchFlags(ids: readonly string[], flags: EntryFlags): void; // 批量改 archived/discarded
  allocateSeq(): number;                            // 预留持久化序号（compact 使用）
  get(id: string): LogEntry | undefined;
  readonly entries: readonly LogEntry[];
  readonly revision: number;
  subscribe(listener: () => void): () => void;
  flush(): Promise<void>;
  readonly ids: LogIdAllocator;
  readonly refs: RefAllocator;
}

export class JsonlContextLog implements ContextLog {
  constructor(store: ContextStore, options?: ContextLogOptions);
}
```

语义：

- `append` 分配 id/msgRef（若 `apiRole !== null` 且未指定），写内存，排队持久化；返回带 id 的 entry。
- `appendMany` 按数组顺序原子地分配与入队；任一校验失败则整批拒绝（不部分写入）。
- `replace` 清空索引与待写队列（用于加载）；不触发持久化。
- `rewind(fromEntryId)`：地址之前（含）保留，之后条目逻辑删除；写 `truncate` 记录；**不回收 id**。
- `get` 使用惰性 `Map` 索引；`rewind`/`replace` 后失效重建。
- `revision` 每次变更 +1；`subscribe` 在变更提交后同步调用监听器（监听器内不得再 append，否则抛错）。
- `flush` 等待待写队列落盘；session 结束前必须调用。

错误：`E_CONTEXT_LOG_CORRUPT`（加载时无法解析）、`E_CONTEXT_PROJECTION_INVALID` 不在此层。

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
```

语义：纯函数；覆盖展开按 data-model §7.3；`summaries` 只含 live summary；不修改入参。

## 6. projection 模块

```ts
// src/context/projection/api.ts
export type InternalMessage = Record<string, unknown>;

export interface ApiProjectionOptions {
  systemPrompt?: string;
  resolveImageRef?: (refPath: string) => { data: string; mediaType: string } | null;
  resolveThinkingArtifact?: (entry: LogEntry) => unknown | null;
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

语义：见 pipeline.md；`enforceToolCallProtocol` 仅在显式 true、且缺失 tool_result 的轮次不在尾部时抛错；`ephemeralTail` 追加为最后一条 user 并标记 `_ephemeral_tail`，不写入日志。

错误：`E_CONTEXT_PROJECTION_INVALID`（协议违规/未知 transport）。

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
  budgetInfo(): ContextBudgetInfo;                // 非法时抛 E_CONTEXT_BUDGET_INVALID
  buildCompactCheck(): (inputTokens: number, outputTokens: number, hasToolCalls: boolean) => CompactCheck;
}
```

语义：`buildCompactCheck` 返回闭包；`hasToolCalls === false` 时不触发 mid_turn；阈值见 compaction.md §1.3。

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
  now?: () => number;
}

export type CompactResult =
  | { status: "committed"; checkpointId: string; compactIndex: number; coveredEntries: number; summaryEntries: number; postTokens: number }
  | { status: "skipped"; reason: "already_running" | "below_threshold" | "no_candidates" | "turn_limit" | "no_reduction" }
  | { status: "failed"; error: DataError };

export class CompactFlow {
  constructor(deps: CompactDeps);
  run(origin: CompactOrigin): Promise<CompactResult>;
}
```

语义：见 compaction.md；`run` 内部维护状态机与每 turn 计数；重入返回 `skipped`。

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

// src/context/storage/store.ts
export interface ContextStore {
  append(records: readonly JsonlRecord[]): Promise<void>;
  readAll(): AsyncIterable<LogEntry>;
  readCheckpoints(): Promise<readonly CheckpointRecord[]>;
  writeArchive(checkpointId: string, entries: readonly LogEntry[]): Promise<{ recordCount: number }>;
  readMeta(): Promise<MetaCounters | null>;
  writeMeta(meta: MetaCounters): Promise<void>;
}

export class JsonlContextStore implements ContextStore {
  constructor(directory: string);   // ~/.sf/sessions/<id>
}
```

语义：

- `append` 串行化；单次 append 最多一个 checkpoint，且 checkpoint 必须是最后一条记录。
- `readAll` 按 seq 顺序产出；遇到坏行抛 `E_CONTEXT_LOG_CORRUPT`（最后一行的截断除外，忽略）。
- `writeArchive` 先写 `.tmp` 再 rename；失败抛 `E_COMPACT_ARCHIVE_REQUIRED`。
- `writeMeta` 同样 temp+rename。

## 11. events 模块

```ts
// src/context/events.ts
export type ContextEvent =
  | { type: "log_changed"; revision: number }
  | { type: "compact_start"; origin: CompactOrigin }
  | { type: "compact_commit"; checkpointId: string; compactIndex: number; coveredEntries: number; summaryEntries: number }
  | { type: "compact_failed"; origin: CompactOrigin; error: DataError }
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

export function rankSearchDocuments(
  documents: readonly SearchDocument[],
  query: string,
  limit: number,
): SearchHit[];

export function buildExcerpt(text: string, query: string, maxChars?: number): string;
```

语义：

- `query` 去首尾空白后大小写不敏感；整句命中 ×5，按空白切分的 token 命中 ×1；单文档命中计数上限 20，避免长文占满分数。
- 分数降序 → `timestamp` 降序 → `id` 升序；过滤 score=0；`limit` 由调用方夹取到 [1,50]。
- `buildExcerpt` 折叠空白；原文不超过 `maxChars` 时原样返回；否则以首个命中为中点取 120 字符窗口，越界补 `…` 并为省略号预留预算，最终长度 ≤ `maxChars`（默认 300）。
- 纯函数、只读入参；不引入持久索引（Phase 1 线性扫描，见 data-model §12）。

工具契约（定义在 `src/tools/regtool.ts` 的 `SEARCH_CONTEXT_TOOL`，执行器在 `src/tools/search_context.ts`）：

- name `search_context`；input `{ query: string; limit?: integer 1..50 }`，默认 10。
- 数据来自 `ToolContext.searchContext?: SearchProvider`，由 session 在上下文存储落地后注入；未注入返回 `SEARCH_CONTEXT_UNAVAILABLE`。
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
Compaction failed: E_COMPACT_CONTINUATION_INVALID: continuation is 120 chars (< 200).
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

## 14. 错误码总表

| 码 | 抛出方 | 触发 | 恢复 |
| --- | --- | --- | --- |
| E_CONTEXT_BUDGET_INVALID | manager | budget ≤ 0 / 缺 context_length | 修配置 |
| E_CONTEXT_LOG_CORRUPT | storage/log | 坏行（非末尾截断） | 告警并继续；必要时备份后重建 |
| E_CONTEXT_PROJECTION_INVALID | projection | 工具协议缺失/非法 | 中止请求，记录 error |
| E_CONTEXT_CHECKPOINT_MISMATCH | storage/load | checkpoint 与 marker/summary/archive 不一致 | 丢弃 checkpoint 并从日志重建 |
| E_COMPACT_CONTINUATION_INVALID | compact/flow | continuation 不合法 | 重试压缩 |
| E_COMPACT_NO_REDUCTION | compact/flow | 无摘要产出 | 跳过并告警 |
| E_COMPACT_TURN_LIMIT | compact/flow | 单 turn 自动压缩 >3 | 停止自动压缩 |
| E_COMPACT_WORKSPACE_LOW | compact/flow | 剩余预算 <40% | 调整范围/重试 |
| E_COMPACT_ARCHIVE_REQUIRED | compact/flow | archive 写失败 | 中止提交（零副作用） |
| SEARCH_CONTEXT_INVALID_ARGUMENT | search_context 工具 | query 为空 / limit 非 1..50 整数 | 由模型修正参数 |
| SEARCH_CONTEXT_UNAVAILABLE | search_context 工具 | `ToolContext.searchContext` 未注入 | session 启动时注入 provider |
| SEARCH_CONTEXT_FAILED | search_context 工具 | provider 抛错或归档不可读 | 告警并继续；不影响主流程 |

`SEARCH_CONTEXT_*` 是工具层错误码（`src/tools/search_context.ts`），不进 `ContextErrorCode`。

## 15. 并发与事务规则

| 场景 | 规则 |
| --- | --- |
| 日志写入 | 单 session 单写者；所有 append/flush 串行化 |
| 投影 | 只读 `entries` 快照；投影期间不得 commit 压缩（由 session 队列保证） |
| 压缩 | CompactFlow 内部 running 标志；重入返回 `skipped` |
| 事件 | 只在内存状态提交后发出；监听器同步调用，异常隔离 |
| 存储 | `append` 串行；archive 先于 `log.flush()`；checkpoint 最后追加 |
| 恢复 | 加载期间不发出事件；加载完成后由 session 发 `log_changed` |

## 16. Phase 1 实现顺序

已落地（Phase 1 核心）：

1. `entry/{types,factories,ids,refs}.ts`
2. `storage/{types,store,jsonl}.ts`（加载/恢复/计数器）
3. `log.ts`（内存 + 队列 + 索引）
4. `window.ts`
5. `projection/{api,merge}.ts`
6. `token.ts`
7. `manager.ts`
8. `compact/{types,threshold,flow}.ts`
9. `events.ts`、`index.ts`、`error.ts`
10. `search.ts` + `search_context` 工具 + regtool 注册

待接线：session 集成（注入 `ContextLog`/`ContextStore`/`searchContext`）、`/compact` 与 `/context` 命令、provider adapter、文档投影、rewind/fork、nudge。

测试：`tests/context/{entry,log,storage,pipeline,compact,search}.test.ts`（49 例）+ `tests/tools/search_context.test.ts`（7 例）。

## 17. 非目标（API 层）

- 不提供 compress/decompress/acp_status 工具（Phase 2 再评估）；`search_context` 已提供（见 §12）。
- 不提供 HTTP/JSON-RPC 接口；一切在进程内。
- 不提供多 writer / 多客户端并发保证。
