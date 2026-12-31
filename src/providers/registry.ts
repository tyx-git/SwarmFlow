/**
 * 提供者工厂 — 将提供者标识符映射到具体提供者类。
 *
 * 分派是数据驱动的：provider id → providerClass（来自提供者
 * 注册表）→ 构造函数。少数有效的非预设 id（openai-chat）
 * 在此保留显式类映射。
 */

import type { ModelConfig } from "../config/index.js";
import { type ProviderClassKind, FACTORY_PROVIDER_SPECS } from "./provider-specs.js";
import type { BaseProvider } from "./base.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenAIResponsesProvider } from "./openai-responses.js";
import { OpenAIChatProvider } from "./openai-chat.js";
import { DeepSeekAnthropicProvider } from "./deepseek-anthropic.js";
import { GeminiGenerateContentProvider } from "./gemini-generate-content.js";
import { SystemError } from "../lib/index.js";

type ProviderCtor = new (config: ModelConfig) => BaseProvider;

const CTOR_BY_CLASS: Record<ProviderClassKind, ProviderCtor> = {
  "anthropic": AnthropicProvider,
  "openai-responses": OpenAIResponsesProvider,
  "openai-chat": OpenAIChatProvider,
  "deepseek-anthropic": DeepSeekAnthropicProvider,
};

/** 非 picker 预设的有效 id 的 provider-class 映射。 */
const EXTRA_PROVIDER_CLASSES: Record<string, ProviderClassKind> = {
  "openai-chat": "openai-chat",
};

const PROVIDER_CLASS_BY_ID: Map<string, ProviderClassKind> = (() => {
  const m = new Map<string, ProviderClassKind>(Object.entries(EXTRA_PROVIDER_CLASSES));
  for (const spec of FACTORY_PROVIDER_SPECS) m.set(spec.id, spec.providerClass);
  return m;
})();

export function createProvider(config: ModelConfig): BaseProvider {
  const provider = config.provider.toLowerCase();
  // settings.json 明确标记的自定义提供商优先按协议分派，允许复用内置 provider ID。
  if (config.custom === true && config.baseUrl) {
    if (config.transportProtocol === "anthropic") return new AnthropicProvider(config);
    if (config.transportProtocol === "responses") return new OpenAIResponsesProvider(config);
    if (config.transportProtocol === "gemini") return new GeminiGenerateContentProvider(config);
    return new OpenAIChatProvider(config);
  }

  const providerClass = PROVIDER_CLASS_BY_ID.get(provider);
  if (providerClass) {
    return new CTOR_BY_CLASS[providerClass](config);
  }
  // 自定义提供者（任意名称 + base_url）：按线路协议分派，
  // 而不是按已知 id。Anthropic 兼容端点使用 Anthropic 类；
  // 其余都按 OpenAI 兼容 chat 处理。
  if (config.baseUrl) {
    if (config.transportProtocol === "anthropic") return new AnthropicProvider(config);
    if (config.transportProtocol === "responses") return new OpenAIResponsesProvider(config);
    if (config.transportProtocol === "gemini") return new GeminiGenerateContentProvider(config);
    return new OpenAIChatProvider(config);
  }
  const supported = [...PROVIDER_CLASS_BY_ID.keys()].sort().join(", ");
  throw new SystemError(`Unknown provider '${config.provider}'. Supported: ${supported}`);
}
