/**
 * attachments 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { IMAGE_MEDIA_TYPES, classifyFile } from "./file-kinds.js";
export { processFileAttachments } from "./pipeline.js";
export { parseReferences } from "./reference.js";
export { hasFiles, hasImages } from "./types.js";
