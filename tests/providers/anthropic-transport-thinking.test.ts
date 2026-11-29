import { describe, expect, it } from "vitest";

import type { ModelConfig } from "../../src/config/types.js";
import { AnthropicProvider } from "../../src/providers/anthropic.js";

function modelConfig(overrides?: Partial<ModelConfig>): ModelConfig {
  return {
    name: "anthropic-test",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    apiKey: "test-key",
    baseUrl: "https://api.anthropic.com",
    temperature: 0.7,
    maxTokens: 4096,
    contextLength: 200_000,
    supportsMultimodal: true,
    thinkingBudget: 0,
    supportsWebSearch: false,
    transportProtocol: "anthropic",
    thinkingEncryption: "none",
    sealedSchema: null,
    extra: {},
    ...overrides,
  };
}

describe("Anthropic transport with non-encrypted thinking", () => {
  it("encodes plain replay text as an unsigned thinking block", () => {
    const provider = new AnthropicProvider(modelConfig());
    const converted = (provider as any)._convertMessages([
      {
        role: "assistant",
        content: "visible answer",
        _thinking_artifact: {
          encryption: "none",
          plainReplayText: "plain summary",
        },
      },
    ]) as { converted: Array<Record<string, unknown>> };

    const assistant = converted.converted[0];
    expect(assistant["role"]).toBe("assistant");
    expect(assistant["content"]).toEqual([
      { type: "thinking", thinking: "plain summary" },
      { type: "text", text: "visible answer" },
    ]);
  });
});
