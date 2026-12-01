/** storage 模块的公共出口；仅重导出本模块实现。 */

export { archiveWindowById, collectPresentationStripIds, deleteArchiveFiles, loadArchiveFile, loadArchiveMutationIndexes, loadArchiveMutationIndexesAsync, loadArchiveTurnIndexes, loadArchiveTurnIndexesAsync, loadArchivedContentIds, loadArchivedDisplaysForEntries, loadArchivedDisplaysForEntriesAsync, loadArchivedMetaForTurnsAsync, loadPresentationCapableEntryIds, retainArchivedMeta, stripEntryForPersistence } from "./archive.js";
export type { ArchiveWindowResult, ArchivedEntryRecord, ArchivedMutationInfo, ArchivedTurnInfo } from "./archive.js";
export { buildLogHead, entryToSnake } from "./log-codec.js";
export { HISTORY_PAGE_CACHE_BYTES, TUI_HISTORY_PAGE_ENTRIES, TuiHistoryPager, estimateEntriesBytes, openTuiHistoryPager } from "./log-history.js";
export { LOG_JSONL, LOG_JSONL_VERSION, appendRecords, loadLogJsonl, loadModelContext, parseRecordLine, readLastSeq, readLogHeader, recordHasCompactMarker, serializeRecord, writeLogJsonlSnapshot } from "./log-jsonl.js";
export type { EntryFlags, JsonlRecord } from "./log-jsonl.js";
export { validateAndRepairLog } from "./log-repair.js";
export { SEALED_INLINE_BUDGET_BYTES, isSealedRef, maybeExternalizeReasoning, pruneSealed, readSealed } from "./log-sealed.js";
export { loadLog, saveSessionSidecars } from "./log-serialization.js";
export type { LoadLogResult } from "./log-serialization.js";
export { capPersistedEntry, shouldPersistEntry } from "./log-write-policy.js";
export { listSessionsInProject } from "./session-list.js";
export type { SessionInfo } from "./session-list.js";
export { createLogSessionMeta } from "./session-meta.js";
export type { LogSessionMeta } from "./session-meta.js";
export { SessionStore } from "./session-store.js";
export type { GlobalTokenStats } from "./session-store.js";
export { randomSessionId } from "./storage-layout.js";
export { fixStorage } from "./storage-repair.js";
