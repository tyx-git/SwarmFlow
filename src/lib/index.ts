/** lib 模块的公共出口；仅重导出本模块实现。 */

export { parseTrackableBashMutation } from "./bash-mutation-parser.js";
export { hashFilesystemPath } from "./filesystem-hash.js";
export { getSwarmflowHomeDir } from "./home-dir.js";
export { SystemError, ErrorCode, errorMessage } from "./errors.js";
export { parseJsonc } from "./jsonc.js";
export { readLineWindowFromFile, readLineWindowFromText, splitDisplayLines, stripDisplayLineCr } from "./line-window.js";
export type { LineWindowResult } from "./line-window.js";
export { projectSlug } from "./project-path.js";
export { MAX_INCOMPLETE_TURN_RETRIES, MAX_NETWORK_RETRIES, turnIncompleteError, computeIncompleteRetryDelay, computeRetryDelay, isRetryableNetworkError, isTurnIncompleteError, isUnauthorizedError, retrySleep } from "./retry.js";
export type { RetryKind } from "./retry.js";
export { EXCLUDE_DIRS, isExcludedDirName, isHiddenName } from "./scan-exclusions.js";
export { truncateUtf8, truncateUtf8Plain } from "./utf8.js";
