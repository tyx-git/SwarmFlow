/** attachments 模块的公共出口；仅重导出本模块实现。 */

export { readClipboardImage } from "./clipboard-image.js";
export { IMAGE_MEDIA_TYPES, classifyFile } from "./file-kinds.js";
export { processImage } from "./image-compress.js";
export type { ProcessedImage } from "./image-compress.js";
export { extractAndSaveImages, resolveImageRef } from "./image-store.js";
export type { ImageStoreContext } from "./image-store.js";
export { processFileAttachments } from "./pipeline.js";
export { parseReferences } from "./reference.js";
export { scanCandidates } from "./scanner.js";
export { hasFiles, hasImages } from "./types.js";
export type { FileAttachResult, FileInfo } from "./types.js";
