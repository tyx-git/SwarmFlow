/**
 * tools 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { SEND_TOOL } from "./catalog/comm.js";
export { payloadBlockBody, resolvePayloadFromToolCallLog } from "./catalog/payload-blocks.js";
export { resolveMcpTools, resolveTools, validateTemplateTools } from "./catalog/selection.js";
export { ParseError, formatParseError, parsePatch } from "./exec/edit/apply-patch/index.js";
export { atomicWriteTextFile, withFileWriteLock } from "./exec/fs/file-write.js";
export { EXCLUDE_DIRS } from "./exec/search/scan-exclusions.js";
export { buildShellNotes } from "./exec/shell/shell-notes.js";
export { toolBuiltinWebSearchPassthrough } from "./exec/web/web-search/tool.js";
export { buildToolResultPreview } from "./loop/display.js";
export { asyncRunToolLoop } from "./loop/run.js";
export type { BeforeToolExecuteCallback, OnToolCallCallback, ResolveToolCallVisibilityCallback, ToolLoopOptions, ToolLoopResult, ToolPreflightContext, ToolPreflightDecision } from "./loop/types.js";
export { argOptionalPath, argOptionalString, argRequiredString, argRequiredStringArray, expectArgsObject, toolArgError } from "./runtime/arg-validation.js";
export { executeTool } from "./runtime/dispatch.js";
export type { ToolExecutor } from "./runtime/executor-types.js";
export { parseTrackableBashMutation } from "./runtime/mutations.js";
export type { BashMutation, BashMutationEntry, FileMutation } from "./runtime/mutations.js";
export { ToolGate, buildToolExecutors, ensureCommTools, ensureSkillTool, ensureTaskTools, registerMcpTools } from "./runtime/runtime.js";
export type { GateAdvisor, GateDecision } from "./runtime/runtime.js";
