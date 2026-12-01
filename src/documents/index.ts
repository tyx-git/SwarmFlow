/**
 * documents 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { isLegacyBinaryDocumentPath, isProjectedDocumentPath, legacyBinaryDocumentMessage, loadProjectedDocumentView, projectedDocumentLabel } from "./view.js";
