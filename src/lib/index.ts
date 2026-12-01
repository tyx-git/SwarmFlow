/**
 * lib 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { hashFilesystemPath } from "./filesystem-hash.js";
export { parseJsonc } from "./jsonc.js";
export { readLineWindowFromFile, readLineWindowFromText, splitDisplayLines, stripDisplayLineCr } from "./line-window.js";
export type { LineWindowResult } from "./line-window.js";
export { MAX_INCOMPLETE_TURN_RETRIES, MAX_NETWORK_RETRIES, TurnIncompleteError, computeIncompleteRetryDelay, computeRetryDelay, isRetryableNetworkError, isTurnIncompleteError, isUnauthorizedError, retrySleep } from "./retry.js";
export type { RetryKind } from "./retry.js";
