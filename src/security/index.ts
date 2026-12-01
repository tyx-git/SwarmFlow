/**
 * security 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { SafePathError, safePath, toPosixPath } from "./path.js";
export type { PathAccessKind } from "./path.js";
export { getSensitiveFileReadReason } from "./sensitive-files.js";
