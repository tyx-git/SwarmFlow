/** tools 模块的公共出口；仅重导出本模块实现。 */

export { ASK_TOOL, AWAIT_EVENT_TOOL, CHECK_STATUS_TOOL, KILL_AGENT_TOOL, SEND_TOOL, SPAWN_TOOL } from "./catalog/comm.js";
export { BASIC_TOOLS, BASIC_TOOLS_MAP } from "./catalog/definitions.js";
export { findPayloadBlocks, payloadBlockBody, removePayloadBlocks, resolvePayloadFromToolCallLog } from "./catalog/payload-blocks.js";
export { resolveMcpTools, resolveTools, validateTemplateTools } from "./catalog/selection.js";
export { JQ, toolJq } from "./exec/data/json-query.js";
export { formatParseError, isPatchParseError, parsePatch } from "./exec/edit/apply-patch/index.js";
export type { FileModifyDisplayData } from "./exec/edit/hunk.js";
export { atomicWriteTextFile, withFileWriteLock } from "./exec/fs/file-write.js";
export { FIND_SYMBOL, toolFindSymbol } from "./exec/search/symbol-search.js";
export { buildShellNotes } from "./exec/shell/shell-notes.js";
export { toolBuiltinWebSearchPassthrough } from "./exec/web/web-search/tool.js";
export { buildToolResultPreview } from "./loop/display.js";
export { asyncRunToolLoop } from "./loop/run.js";
export type { BeforeToolExecuteCallback, OnToolCallCallback, ResolveToolCallVisibilityCallback, ToolLoopOptions, ToolLoopResult, ToolPreflightContext, ToolPreflightDecision } from "./loop/types.js";
export { argOptionalPath, argOptionalString, argRequiredString, argRequiredStringArray, expectArgsObject, toolArgError } from "./runtime/arg-validation.js";
export { executeTool } from "./runtime/dispatch.js";
export type { ToolExecutor } from "./runtime/executor-types.js";
export type { BashMutation, BashMutationEntry, FileMutation } from "./runtime/mutations.js";
export { ToolGate, buildToolExecutors, ensureCommTools, ensureSkillTool, ensureTaskTools, registerMcpTools } from "./runtime/runtime.js";
export type { GateAdvisor, GateDecision } from "./runtime/runtime.js";
