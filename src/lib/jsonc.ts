import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { appError, DataCode, err, ok, type ToolsResult } from "../error/base.js";

const UTF8_BOM = "\uFEFF";

// 把字符偏移换算成 1-based 行列，仅用于错误信息。 
function toLineColumn(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i += 1) {
    if (text.charCodeAt(i) === 0x0a) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

// 解析 JSONC（允许注释与尾随逗号）；语法错误作为值返回，不抛异常、不再返回 undefined。
export function parseJsonc<T = unknown>(text: string): ToolsResult<T> | ToolsResult<string> {
  const source = text.startsWith(UTF8_BOM) ? text.slice(1) : text;
  const errors: ParseError[] = [];
  const value: unknown = parse(source, errors, {
    allowTrailingComma: true,
    disallowComments: false,
    allowEmptyContent: false,
  });
  const first = errors[0];
  if (first) {
    const { line, column } = toLineColumn(source, first.offset);
    return err(
      appError(
        DataCode.JsoncParseError,
        `JSONC 解析失败（第 ${line} 行第 ${column} 列）：${printParseErrorCode(first.error)}`,
        first,
      ),
    );
  }
  return ok(value as T);
}