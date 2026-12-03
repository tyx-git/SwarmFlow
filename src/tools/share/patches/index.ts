// Codex apply_patch 引擎的公共出口。
// 逻辑移植自 OpenAI Codex（Apache-2.0），归属见本目录 NOTICE。

export { BEGIN_PATCH_MARKER, END_PATCH_MARKER, EOF_MARKER } from "./parse/markers.js";
export { parsePatch } from "./parse/parser.js";
export { ParseError, formatParseError } from "./parse/types.js";
export type { Hunk, ParseErrorKind, UpdateFileChunk } from "./parse/types.js";
export { applyHunks, ApplyPatchFailure } from "./apply/apply.js";
export type { AffectedChange, AffectedPaths, PatchIo } from "./apply/apply.js";
