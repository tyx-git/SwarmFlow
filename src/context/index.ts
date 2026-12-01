/**
 * context 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { ContextTagStripBuffer, allocateContextId, stripContextTags } from "./context-tags.js";
export { createAgentResult, createAskRequest, createAskResolution, createAssistantText, createCommandEcho, createCompactContext, createCompactMarker, createError, createInputReceived, createReasoning, createStatus, createSystemPrompt, createTokenUpdate, createToolCall, createToolResult, createUserMessage, createWorkEnd, createWorkStart } from "./entry/factories.js";
export { LogIdAllocator } from "./entry/id-allocator.js";
export type { LogEntry, LogEntryType, TuiDisplayKind, TurnKind } from "./entry/types.js";
export { createEphemeralLogState } from "./ephemeral-log.js";
export { MessageBlock, context } from "./primitives.js";
export { projectToApiMessages } from "./projection/api.js";
export { estimateEntryTokens } from "./token-estimate.js";
