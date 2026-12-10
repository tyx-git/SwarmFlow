// 会话装配：把 log / store / manager / compact / 检索接到一起，并提供加载与修复入口。
// 加载顺序见 compaction.md §7：读快照 → 校验 checkpoint → 只追加式修复 → 替换日志内存。
import { join } from "node:path";

import { getSwarmflowHomeDir } from "../settings/base.js";
import type { ToolContext } from "../tools/share/types.js";
import { createContextSearchProvider, type SearchProvider } from "./search.js";
import type { CompactResult, SummarizeFn } from "./compact/types.js";
import { CompactFlow } from "./compact/flow.js";
import { resolveThresholds, type CompactThresholds } from "./compact/threshold.js";
import type { ContextEmitter } from "./events.js";
import { DataCode } from "../error/base.js";
import { contextError } from "./error.js";
import { createTokenUpdate } from "./entry/factories.js";
import type { LogEntry } from "./entry/types.js";
import { JsonlContextLog } from "./log.js";
import { ContextManager, type ContextManagerDeps } from "./manager.js";
import { JsonlContextStore } from "./storage/jsonl.js";
import { DirectoryLock } from "./storage/lock.js";
import type { DirectoryLockOptions } from "./storage/lock.js";
import type { ContextStore } from "./storage/store.js";
import type { CheckpointRecord, ContextSnapshot, EntryFlags } from "./storage/types.js";
import {
  projectToApiMessages,
  type ApiProjectionOptions,
  type ProjectionResult,
} from "./projection/api.js";
import { truncateLargeToolOutputs } from "./projection/truncate.js";
import { defaultTokenEstimator } from "./token.js";
import { buildActiveContextView, isSummary } from "./window.js";

// 坏 checkpoint 的丢弃原因：每一种都对应 compaction.md §7 的一条校验。
export type DiscardedCheckpointReason =
  | "archive_missing"
  | "checkpoint_missing"
  | "index_mismatch"
  | "marker_missing"
  | "summary_missing"
  | "coverage_unknown";

export interface DiscardedCheckpoint {
  checkpointId: string;
  reason: DiscardedCheckpointReason;
  // 被这次丢弃牵连而恢复投影的条目数。
  restoredEntries: number;
}

export interface LoadContextResult {
  entries: readonly LogEntry[];
  lastSeq: number;
  checkpoints: readonly CheckpointRecord[];
  discarded: readonly DiscardedCheckpoint[];
  warnings: readonly string[];
}

export interface ContextReportBlock {
  checkpointId: string;
  coveredEntries: number;
}

export interface ContextReport {
  totalTokens: number;
  tokenSource: "usage" | "estimate" | "none";
  budget: number;
  activeBlocks: readonly ContextReportBlock[];
  logEntries: number;
  revision: number;
  lastCheckpointId: string | null;
}

export interface ContextSessionOptions {
  // 会话目录；默认 ~/.sf/sessions/<sessionId>/context。
  directory: string;
  // 会话标识；只用于 meta.json 的诊断字段。
  sessionId?: string;
  summarize: SummarizeFn;
  // 预算来源：直接复用 ContextManager 的依赖形状。
  budget: ContextManagerDeps;
  thresholds?: Partial<CompactThresholds>;
  events?: ContextEmitter;
  preserveRecentMessages?: number;
  preserveRecentTokens?: number;
  protectedTools?: readonly string[];
  // 注入替换实现（测试用）；缺省是 JSONL 存储。
  store?: ContextStore;
  // 归档目录：archiveFile 在检索结果里用绝对路径，便于直接打开。
  archiveDir?: string;
  // 目录锁：同一目录同一时间只允许一个进程装载。缺省在未注入 store 时为 true；
  // 注入内存实现（测试/嵌入）时由调用方自己决定排他性。
  lock?: boolean;
  lockOptions?: DirectoryLockOptions;
  // 锁目录；缺省就是会话目录本身。
  lockDirectory?: string;
}

// 会话目录名只允许安全字符：sessionId 来自外部（CLI/宿主），拼进路径前必须挡住
// 分隔符、上跳与绝对路径，否则 ~/.sf/sessions 之下可以写到任意位置。
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function defaultContextDirectory(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw contextError(
      DataCode.ContextSessionInvalid,
      `Invalid session id "${sessionId}": expected ${SESSION_ID_PATTERN.source}`,
    );
  }
  return join(getSwarmflowHomeDir(), "sessions", sessionId, "context");
}

export interface ProjectOptions extends Omit<ApiProjectionOptions, "estimator"> {
  // 紧急带兜底裁剪；默认开启，关掉只用于对照测试。
  truncate?: boolean;
  // 比较口径的用量；缺省取最近一次 token_update，没有则用本次投影的估算。
  totalTokens?: number;
}

export interface ContextProjection extends ProjectionResult {
  truncatedCount: number;
  savedTokens: number;
}

export interface CheckpointValidation {
  checkpoint: CheckpointRecord;
  coveredIds: readonly string[];
  discarded?: DiscardedCheckpointReason;
}

// 一组没有提交点的折叠产物（marker + compact_context + summaries）。只有「记录写成功、
// 提交点写失败」或「提交写到一半崩溃」才会留下它们：这次折叠从未被确认，装载时必须
// 整体丢弃，否则窗口会把它当成生效折叠（见 data-model I-19）。
interface OrphanFold {
  checkpointId: string;
  markerId: string;
  entryIds: string[];
  coveredIds: string[];
}

export class ContextSession {
  readonly store: ContextStore;
  readonly log: JsonlContextLog;
  readonly manager: ContextManager;
  readonly flow: CompactFlow;
  readonly searchProvider: SearchProvider;
  private readonly archiveDir: string;
  // 与 ContextManager 共用同一份已解析阈值：投影兜底要用同一个 emergencyPct。
  private readonly thresholds: CompactThresholds;
  private lock: DirectoryLock | null = null;

  constructor(private readonly options: ContextSessionOptions) {
    this.store = options.store ?? new JsonlContextStore(options.directory);
    this.archiveDir = options.archiveDir ?? join(options.directory, "archive");
    this.log = new JsonlContextLog(this.store);
    this.thresholds = resolveThresholds(options.thresholds);
    this.manager = new ContextManager(options.budget, this.thresholds);
    this.flow = new CompactFlow({
      log: this.log,
      store: this.store,
      manager: this.manager,
      summarize: options.summarize,
      thresholds: options.thresholds,
      events: options.events,
      preserveRecentMessages: options.preserveRecentMessages,
      preserveRecentTokens: options.preserveRecentTokens,
      protectedTools: options.protectedTools,
    });
    this.searchProvider = createContextSearchProvider({
      log: this.log,
      store: this.store,
      archiveDir: this.archiveDir,
    });
  }

  // 装载前先拿目录锁：被别的进程占着就不读不写——两个进程交替写同一份
  // log.jsonl 会让 seq 单调与 pending 语义全部失效。
  private async acquireLock(): Promise<void> {
    if (this.lock !== null) return;
    const enabled = this.options.lock ?? this.options.store === undefined;
    if (!enabled) return;
    this.lock = await DirectoryLock.acquire(
      this.options.lockDirectory ?? this.options.directory,
      this.options.lockOptions,
    );
  }

  // 关闭会话：先落盘再放锁。顺序不能反——先放锁会让别的进程在本次记录
  // 还没落盘时就读到旧日志。
  async close(): Promise<void> {
    await this.flush();
    const lock = this.lock;
    this.lock = null;
    await lock?.release();
  }

  // 目录归属：缺失就写入，冲突就拒绝——两个会话静默共用一个日志比直接失败更糟。
  private async ensureSessionMarker(): Promise<void> {
    const sessionId = this.options.sessionId ?? "unknown";
    const existing = await this.store.readSession();
    if (existing === null) {
      await this.store.writeSession({ version: 1, sessionId, createdAt: Date.now() });
      return;
    }
    if (existing.sessionId !== sessionId) {
      throw contextError(
        DataCode.ContextSessionMismatch,
        `Context directory ${this.options.directory} belongs to session ${existing.sessionId}, not ${sessionId}`,
      );
    }
  }

  // 读取日志、丢弃坏 checkpoint、把修复作为 patch 记录追加，然后替换内存状态。
  async load(): Promise<LoadContextResult> {
    await this.acquireLock();
    await this.ensureSessionMarker();
    const snapshot: ContextSnapshot = await this.store.readSnapshot();
    const validations = await this.validateCheckpoints(snapshot);
    const discarded = validations.filter((item) => item.discarded !== undefined);
    const kept = validations.filter((item) => item.discarded === undefined);
    const orphans = this.findOrphanFolds(snapshot);

    const meta = await this.store.readMeta();
    this.log.replace({
      entries: snapshot.entries,
      lastSeq: snapshot.lastSeq,
      counters: meta?.counters,
    });

    // 修复只追加 patch 记录，不重写历史行（compaction.md §7）。
    const discardIds: string[] = [];
    for (const item of discarded) {
      discardIds.push(
        item.checkpoint.markerId,
        ...snapshot.entries
          .filter(
            (entry) =>
              entry.meta?.["checkpointId"] === item.checkpoint.checkpointId && entry.type !== "compact_marker",
          )
          .map((entry) => entry.id),
      );
    }
    // 没有提交点的折叠组：这次提交从未被确认，marker/context/summary 一律不可见。
    for (const fold of orphans.folds) {
      discardIds.push(fold.markerId, ...fold.entryIds);
    }
    discardIds.push(...orphans.markers);
    const discardedIds = new Set(discardIds.filter((id) => this.log.get(id) !== undefined));
    if (discardedIds.size > 0) {
      this.log.patchFlags([...discardedIds], { discarded: true } satisfies EntryFlags);
    }

    // 归档标记只能由仍然生效的 checkpoint 支撑：条目被标成 archived 却没有被任何保留
    // checkpoint 覆盖时，它既不在窗口里（archived 不可见）也没有摘要代表它，等于永久蒸发。
    // 坏 checkpoint、孤儿折叠、写了一半的提交都会留下这种标记，一律撤销。
    const keptCovered = new Set(kept.flatMap((item) => item.coveredIds));
    const unarchiveIds = new Set<string>();
    for (const entry of snapshot.entries) {
      if (entry.archived !== true || keptCovered.has(entry.id)) continue;
      unarchiveIds.add(entry.id);
    }
    if (unarchiveIds.size > 0) {
      this.log.patchFlags([...unarchiveIds], { archived: false } satisfies EntryFlags);
    }
    if (discardedIds.size > 0 || unarchiveIds.size > 0) {
      await this.log.flush();
      // 修复改变了折叠形态，计数器快照要跟上；meta 写失败不影响本次装载。
      await this.writeMeta().catch(() => {});
    }

    return {
      entries: this.log.entries,
      lastSeq: snapshot.lastSeq,
      checkpoints: kept.map((item) => item.checkpoint),
      discarded: [
        ...discarded.map((item) => ({
          checkpointId: item.checkpoint.checkpointId,
          reason: item.discarded as DiscardedCheckpointReason,
          restoredEntries: item.coveredIds.filter((id) => unarchiveIds.has(id)).length,
        })),
        ...orphans.folds.map((fold) => ({
          checkpointId: fold.checkpointId,
          reason: "checkpoint_missing" as const,
          restoredEntries: fold.coveredIds.filter((id) => unarchiveIds.has(id)).length,
        })),
      ],
      warnings: [...snapshot.warnings, ...orphans.warnings],
    };
  }

  private async validateCheckpoints(snapshot: ContextSnapshot): Promise<CheckpointValidation[]> {
    const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
    const results: CheckpointValidation[] = [];

    // 同一 checkpointId 出现两次是日志自相矛盾（合并过日志或重复提交），
    // 无法判断哪一份权威——此时宁可拒绝装载，也不猜。
    const seen = new Set<string>();
    for (const checkpoint of snapshot.checkpoints) {
      if (seen.has(checkpoint.checkpointId)) {
        throw contextError(
          DataCode.ContextCheckpointMismatch,
          `Checkpoint ${checkpoint.checkpointId} appears more than once in the log`,
        );
      }
      seen.add(checkpoint.checkpointId);
    }

    for (const checkpoint of snapshot.checkpoints) {
      const marker = byId.get(checkpoint.markerId);
      // 上一轮已经修过的 checkpoint 不再重复报（修复只发生在加载时，重载必须幂等）。
      if (marker?.type === "compact_marker" && marker.discarded === true) continue;

      const summaries = snapshot.entries.filter(
        (entry): entry is LogEntry<"summary"> =>
          entry.type === "summary" &&
          entry.meta?.["checkpointId"] === checkpoint.checkpointId &&
          entry.discarded !== true,
      );
      const compactContext = snapshot.entries.some(
        (entry) =>
          entry.type === "compact_context" &&
          entry.meta?.["checkpointId"] === checkpoint.checkpointId &&
          entry.discarded !== true,
      );
      const archive = await this.store.readArchive(checkpoint.checkpointId);
      const declaredCovered = [...new Set(summaries.flatMap((summary) => summary.content.coveredEntryIds))];
      // 摘要本身丢了就用归档里的 id 兜底：归档是压缩前的完整条目（I-9）。
      const coveredIds = declaredCovered.length > 0 ? declaredCovered : (archive ?? []).map((entry) => entry.id);

      if (!marker || marker.type !== "compact_marker") {
        results.push({ checkpoint, coveredIds, discarded: "marker_missing" });
        continue;
      }
      if (!compactContext) {
        results.push({ checkpoint, coveredIds, discarded: "marker_missing" });
        continue;
      }
      if (summaries.length === 0) {
        results.push({ checkpoint, coveredIds, discarded: "summary_missing" });
        continue;
      }
      if (coveredIds.some((id) => !byId.has(id))) {
        results.push({ checkpoint, coveredIds, discarded: "coverage_unknown" });
        continue;
      }
      if (archive === null) {
        results.push({ checkpoint, coveredIds, discarded: "archive_missing" });
        continue;
      }
      const archivedIds = new Set(archive.map((entry) => entry.id));
      if (archivedIds.size !== coveredIds.length || coveredIds.some((id) => !archivedIds.has(id))) {
        results.push({ checkpoint, coveredIds, discarded: "index_mismatch" });
        continue;
      }

      results.push({ checkpoint, coveredIds });
    }

    return results;
  }

  // 没有提交点的折叠组：只有「记录写成功、提交点写失败」或「提交写到一半崩溃」才会
  // 留下它们（见 data-model I-19）。checkpoint 记录是唯一权威——日志里出现的折叠产物
  // 找不到对应 checkpoint 时，这次折叠从未发生，装载时整体丢弃。
  //
  // 归属判定只看记录本身（meta.json 只是诊断缓存）：marker 没有 meta.checkpointId，
  // 靠「是否被任何 checkpoint.markerId 引用」判定；compact_context/summary 带
  // meta.checkpointId，靠它是否在 checkpoint 记录集合里判定。
  private findOrphanFolds(snapshot: ContextSnapshot): {
    folds: OrphanFold[];
    markers: string[];
    warnings: string[];
  } {
    const committed = new Set(snapshot.checkpoints.map((checkpoint) => checkpoint.checkpointId));
    const committedMarkers = new Set(snapshot.checkpoints.map((checkpoint) => checkpoint.markerId));
    const folds = new Map<string, OrphanFold>();
    const markers: string[] = [];
    let pendingMarker: string | null = null;

    for (const entry of snapshot.entries) {
      // 上一轮已修过的条目不再重复报，修复必须幂等。
      if (entry.discarded === true) continue;
      if (entry.type === "compact_marker") {
        if (committedMarkers.has(entry.id)) continue;
        // 连着两个孤儿 marker：前一个后面的折叠根本没写进去，单独丢。
        if (pendingMarker !== null) markers.push(pendingMarker);
        pendingMarker = entry.id;
        continue;
      }
      if (entry.type !== "compact_context" && entry.type !== "summary") continue;
      const checkpointId = entry.meta?.["checkpointId"];
      // 已提交的组到此为止；没有归属信息的条目没有折叠语义，原样保留。
      if (typeof checkpointId !== "string" || committed.has(checkpointId)) {
        pendingMarker = null;
        continue;
      }
      let fold = folds.get(checkpointId);
      if (fold === undefined) {
        fold = { checkpointId, markerId: pendingMarker ?? "", entryIds: [], coveredIds: [] };
        folds.set(checkpointId, fold);
        pendingMarker = null;
      }
      fold.entryIds.push(entry.id);
      if (isSummary(entry)) fold.coveredIds.push(...entry.content.coveredEntryIds);
    }
    if (pendingMarker !== null) markers.push(pendingMarker);

    return {
      folds: [...folds.values()],
      markers,
      // 只写进 marker 就断了：它不是一个 checkpoint，不该出现在 discarded 列表里。
      warnings: markers.map((id) => `dropped compact_marker ${id} without a checkpoint`),
    };
  }

  // 投影出站消息：在纯投影之上加紧急带兜底。裁剪只作用于投影结果，不动日志与归档，
  // 因此原文始终可检索；输入相同则输出相同，prefix-cache 仍然稳定。
  project(options: ProjectOptions = {}): ContextProjection {
    const { truncate = true, totalTokens, ...projectionOptions } = options;
    const estimator = defaultTokenEstimator;
    const projection = projectToApiMessages(this.log.entries, { ...projectionOptions, estimator });
    if (!truncate) {
      return { ...projection, truncatedCount: 0, savedTokens: 0 };
    }

    const report = this.report();
    // 有真实 usage 就用它（与 CompactFlow 同一口径），没有则退回本次投影的估算。
    const usage = totalTokens ?? (report.totalTokens > 0 ? report.totalTokens : projection.estimatedTokens);
    const truncated = truncateLargeToolOutputs(projection.messages, {
      totalTokens: usage,
      budget: report.budget,
      emergencyPct: this.thresholds.emergencyPct,
      countText: estimator.countText,
    });
    return {
      messages: truncated.messages,
      stablePrefixEnd: projection.stablePrefixEnd,
      estimatedTokens:
        truncated.truncatedCount > 0
          ? estimator.estimateMessages(truncated.messages)
          : projection.estimatedTokens,
      truncatedCount: truncated.truncatedCount,
      savedTokens: truncated.savedTokens,
    };
  }

  // 注入给工具层的上下文：search_context 通过它检索已折叠历史。
  toolContext(workspaceRoot: string, extra: Omit<ToolContext, "workspaceRoot" | "searchContext"> = {}): ToolContext {
    return { ...extra, workspaceRoot, searchContext: this.searchProvider };
  }

  async compact(origin: "auto" | "manual" | "before_turn" | "mid_turn" = "manual"): Promise<CompactResult> {
    const result = await this.flow.run(origin);
    if (result.status === "committed") {
      // 提交后立刻写一条估算用量：否则分带判定会一直用压缩前的旧样本，
      // 刚压完就又被判进高压带（甚至紧急带），形成「压完立刻再压」的循环。
      this.recordUsage({
        inputTokens: result.postTokens,
        outputTokens: 0,
        source: "estimate",
      });
      // 每次提交后刷新计数器快照；meta 是诊断缓存，写失败不影响已提交的压缩。
      await this.writeMeta().catch(() => {});
    }
    return result;
  }

  flush(): Promise<void> {
    return this.log.flush();
  }

  // TODO(session-loop): 由 turn 循环在每次响应后调用。它是分带判定的唯一输入源：
  // 没有 token_update，CompactFlow 读到的 totalTokens 永远是 0，自动压缩一次都不会触发。
  recordUsage(usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    contextTokens?: number;
    source?: "usage" | "estimate";
  }): LogEntry<"token_update"> {
    const turnIndex = this.log.entries.at(-1)?.turnIndex ?? 0;
    return this.log.append(
      createTokenUpdate(this.log.ids.next("token_update"), turnIndex, {
        ...usage,
        source: usage.source ?? "usage",
      }),
    ) as LogEntry<"token_update">;
  }

  // 把计数器快照写进 meta.json（诊断用，不参与恢复）。按固定间隔落盘即可：
  // 恢复的正确性由 log.jsonl 保证，meta 只是让 /context 与排障能看到进度。
  async writeMeta(): Promise<void> {
    const entries = this.log.entries;
    await this.store.writeMeta({
      version: 1,
      sessionId: this.options.sessionId ?? "unknown",
      lastSeq: this.log.lastSeq,
      lastCheckpointId: this.report().lastCheckpointId,
      counters: { entry: this.log.ids.snapshotCounters(), ref: this.log.refs.snapshotCounters() },
      createdAt: entries.length > 0 ? entries[0].timestamp : Date.now(),
      updatedAt: Date.now(),
    });
  }

  // /context 命令的数据源：只报事实，格式化交给命令层。
  report(): ContextReport {
    const entries = this.log.entries;
    const view = buildActiveContextView(entries);
    const lastTokenUpdate = [...entries]
      .reverse()
      .find((entry): entry is LogEntry<"token_update"> => entry.type === "token_update");
    const totalTokens = lastTokenUpdate
      ? lastTokenUpdate.content.inputTokens + lastTokenUpdate.content.outputTokens
      : 0;

    let budget = 0;
    try {
      budget = this.manager.budgetInfo().budget;
    } catch {
      // 预算不可算（模型未配置）时报告 0，让命令层提示配置问题而不是崩溃。
      budget = 0;
    }

    const summariesByCheckpoint = new Map<string, number>();
    for (const summary of view.summaries) {
      if (!isSummary(summary)) continue;
      const checkpointId = summary.meta?.["checkpointId"];
      if (typeof checkpointId !== "string") continue;
      summariesByCheckpoint.set(
        checkpointId,
        (summariesByCheckpoint.get(checkpointId) ?? 0) + summary.content.coveredEntryIds.length,
      );
    }

    // 最后一次提交由 compact_context 条目确定：它每次压缩写一条、且不过期。
    // 不能取 view.summaries 的末位——summaries 不含被后续 checkpoint 覆盖的旧块，
    // 顺序也不保证等于提交顺序。
    const lastCompactContext = [...entries]
      .reverse()
      .find(
        (entry): entry is LogEntry<"compact_context"> =>
          entry.type === "compact_context" && entry.discarded !== true,
      );

    return {
      totalTokens,
      tokenSource: lastTokenUpdate?.content.source ?? "none",
      budget,
      activeBlocks: [...summariesByCheckpoint].map(([checkpointId, coveredEntries]) => ({
        checkpointId,
        coveredEntries,
      })),
      logEntries: entries.length,
      revision: this.log.revision,
      lastCheckpointId: typeof lastCompactContext?.meta?.["checkpointId"] === "string"
        ? (lastCompactContext.meta["checkpointId"] as string)
        : null,
    };
  }
}

export function openContextSession(options: ContextSessionOptions): ContextSession {
  if (options.directory.trim() === "") {
    throw contextError(DataCode.ContextLogCorrupt, "ContextSession requires a non-empty directory");
  }
  return new ContextSession(options);
}
