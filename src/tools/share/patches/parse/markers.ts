// Codex apply_patch 的标记常量与行切分。上游许可与归属见 patches/NOTICE。

export const BEGIN_PATCH_MARKER = "*** Begin Patch";
export const END_PATCH_MARKER = "*** End Patch";
export const EOF_MARKER = "*** End of File";

// 模型可能返回 CRLF、孤立 CR 或重复 CR；`\r\r\n` 只算一个换行。
export function normalizeBlockLineEndings(text: string): string {
  return text.replace(/\r+\n/g, "\n").replace(/\r/g, "\n");
}

// 去首尾空白后按 LF 切行；空文本返回空数组。
export function splitPatchLines(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  return normalizeBlockLineEndings(trimmed).split("\n");
}
