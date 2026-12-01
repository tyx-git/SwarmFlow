/** hooks 模块的公共出口；仅重导出本模块实现。 */

export { HookRuntime } from "./dispatcher.js";
export type { HookEvalResult } from "./dispatcher.js";
export { loadHooksFromDir, loadHooksMulti } from "./loader.js";
export { runHookCommand } from "./runner.js";
export type { HookRunResult } from "./runner.js";
export { CONTEXT_EVENTS, DECISION_EVENTS, FAIL_CLOSED_EVENTS, INPUT_UPDATE_EVENTS } from "./types.js";
export type { HookEvent, HookManifest, HookMatcher, HookOutput, HookPayload } from "./types.js";
