/**
 * 密封思考载荷的线格式标签。
 *
 * 同一厂商的不同端点也可能形状不同（OpenAI 的 chat 与 responses），
 * 因此密封载荷只在声明了相同模式字符串的端点之间往返。
 * 新模式默认"与其他所有模式不兼容"——共享需新提供商选择加入现有字符串之一。
 */
export const SEALED_SCHEMAS = {
  openaiResponses: "responses",
  anthropicMessages: "messages",
  gemini: "gemini",
} as const;

/** 密封载荷的线格式：`sealedPayload` 按哪种协议格式封装。 */
export type SealedSchema = (typeof SEALED_SCHEMAS)[keyof typeof SEALED_SCHEMAS];

/** 运行时校验：只接受已登记的线格式，未知字符串按未声明处理。 */
export function isSealedSchema(value: unknown): value is SealedSchema {
  return (
    typeof value === "string" &&
    (Object.values(SEALED_SCHEMAS) as readonly string[]).includes(value)
  );
}
