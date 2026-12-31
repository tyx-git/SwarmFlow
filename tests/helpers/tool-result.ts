/**
 * 测试辅助：把工具实现的返回值收敛成 `ToolResult` 并取出模型可见文案。
 *
 * 工具实现现在返回 `string | ToolResult`（成功仍可直接返回字符串），
 * 测试不应再假设"返回值是字符串"或"失败靠 `ERROR:` 前缀识别"。
 * 断言一律走 `toolSuccess` / `toolFailure`，让失败码和文案都被检查到。
 */

import { expect } from "vitest";

import { ToolResult, type ToolErrorCode } from "../../src/providers/response.js";

/** 统一入口：字符串视为成功结果，`ToolResult` 原样返回。 */
export function asToolResult(value: unknown): ToolResult {
  return ToolResult.from(value);
}

/** 断言成功，返回给模型看的文本。 */
export function toolSuccess(value: unknown): string {
  const result = asToolResult(value);
  expect(result.status).toBe("success");
  return result.message;
}

/** 断言失败（可指定错误码），返回给模型看的错误文案。 */
export function toolFailure(value: unknown, code?: ToolErrorCode): string {
  const result = asToolResult(value);
  expect(result.status).toBe("error");
  if (code !== undefined) expect(result.code).toBe(code);
  return result.message;
}
