/** context 模块的公共出口；仅重导出本模块实现。 */

export { COMPACT_MARKER_ROLE, isCompactMarker } from "./compact-marker.js";
export type { CompactMarker } from "./compact-marker.js";
export { CONTEXT_ID_KEY, ContextTagStripBuffer, allocateContextId, injectContextIdTag, stripContextTags } from "./context-tags.js";
export { createAgentResult, createAskRequest, createAskResolution, createAssistantText, createCommandEcho, createCompactContext, createCompactMarker, createError, createInputReceived, createReasoning, createStatus, createSystemPrompt, createTokenUpdate, createToolCall, createToolResult, createUserMessage, createWorkEnd, createWorkStart } from "./entry/factories.js";
export { LogIdAllocator } from "./entry/id-allocator.js";
export type { LogEntry, LogEntryType, TuiDisplayKind, TurnKind } from "./entry/types.js";
export { createEphemeralLogState } from "./ephemeral-log.js";
export { mergeConsecutiveSameRole } from "./message-merging.js";
export { MessageBlock, combine, context, prompt } from "./primitives.js";
export { projectToApiMessages } from "./projection/api.js";
export { projectQueuedInputs, projectToTuiEntries } from "./projection/tui.js";
export { estimateEntryTokens } from "./token-estimate.js";
