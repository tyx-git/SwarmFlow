// 补丁解析结果的类型与解析错误。

export interface UpdateFileChunk {
  // `@@ xxx` 锚点；只用于定位，不参与替换。
  changeContext: string | null;
  oldLines: string[];
  newLines: string[];
  // (oldLines 下标, newLines 下标) 对，标识真正的 context 行。
  contextLineIndices: Array<[number, number]>;
  isEndOfFile: boolean;
}

export type Hunk =
  | { kind: "add"; path: string; contents: string }
  | { kind: "delete"; path: string }
  | {
      kind: "update";
      path: string;
      movePath: string | null;
      chunks: UpdateFileChunk[];
    };

export type ParseErrorKind = "invalid_patch" | "invalid_hunk";

export class ParseError extends Error {
  readonly kind: ParseErrorKind;
  readonly lineNumber?: number;

  constructor(kind: ParseErrorKind, message: string, lineNumber?: number) {
    super(message);
    this.name = "ParseError";
    this.kind = kind;
    if (lineNumber !== undefined) this.lineNumber = lineNumber;
  }
}

export function formatParseError(error: ParseError): string {
  if (error.kind === "invalid_patch") {
    return `Invalid patch: ${error.message}`;
  }
  return `Invalid patch hunk on line ${error.lineNumber ?? 0}: ${error.message}`;
}
