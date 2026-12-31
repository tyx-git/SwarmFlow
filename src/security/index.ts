/** security 模块的公共出口；仅重导出本模块实现。 */

export { isSafePathError, safePath, toPosixPath } from "./path.js";
export type { PathAccessKind, SafePathErrorDetails } from "./path.js";
export { getSensitiveFileReadReason } from "./sensitive-files.js";
