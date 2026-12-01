import { type StoredProviderProtocol, storedProtocolFromWire, wireProtocolFromStored } from "./provider-protocol.js";

/**
 * 把用户粘贴的端点规范化为所选 SDK 期望的 base URL。
 * 可选 protocol 参数为尚未选定协议的调用方保留后缀推断；供应商配置流程
 * 会直接传入所选协议。
 * `changed` 表示发生了空白、末尾斜杠、端点后缀清理或版本根补全等改动。
 */
export function normalizeEndpointUrl(raw: string, selectedProtocol?: string): {
  baseUrl: string;
  protocol?: StoredProviderProtocol | null;
  changed: boolean;
} {
  const cleaned = raw.trim().replace(/\/+$/, "");
  const wireProtocol = selectedProtocol ? wireProtocolFromStored(selectedProtocol) : undefined;
  let protocol: StoredProviderProtocol | null = selectedProtocol
    ? storedProtocolFromWire(wireProtocol!)
    : null;
  let baseUrl = cleaned;

  if (wireProtocol === "anthropic-messages" || (!wireProtocol && /\/(?:v\d+\/)?messages$/i.test(cleaned))) {
    baseUrl = baseUrl.replace(/\/(?:v\d+\/)?messages$/i, "");
    baseUrl = baseUrl.replace(/\/v\d+$/i, "");
    protocol ??= "anthropic";
  } else if (wireProtocol === "openai-chat-completions" || (!wireProtocol && /\/chat\/completions$/i.test(cleaned))) {
    baseUrl = baseUrl.replace(/\/chat\/completions$/i, "");
    protocol ??= "openai-chat";
  } else if (wireProtocol === "openai-responses" || (!wireProtocol && /\/responses$/i.test(cleaned))) {
    baseUrl = baseUrl.replace(/\/responses$/i, "");
    protocol ??= "openai-responses";
  } else if (wireProtocol === "gemini-generate-content" || (!wireProtocol && /\/models\/[^/]+:generateContent$/i.test(cleaned))) {
    baseUrl = baseUrl.replace(/\/models\/[^/]+:generateContent$/i, "");
    baseUrl = baseUrl.replace(/:generateContent$/i, "");
    protocol ??= "gemini";
  }

  // openai SDK 请求 `<baseURL>/chat/completions` 与 `<baseURL>/responses`，而
  // OpenAI 兼容服务（含 /v1/models 发现）一律挂在 /v1 下；用户只填到主机名时
  // 补上版本根。Anthropic SDK 自带 `/v1/messages`，所以它的 base 不能带版本段。
  const effectiveWire = wireProtocol ?? (protocol ? wireProtocolFromStored(protocol) : undefined);
  if ((effectiveWire === "openai-chat-completions" || effectiveWire === "openai-responses")
    && /^https?:\/\//i.test(baseUrl)
    && !/\/v\d+$/i.test(baseUrl)) {
    baseUrl = `${baseUrl}/v1`;
  }

  return { baseUrl, protocol, changed: baseUrl !== raw };
}

