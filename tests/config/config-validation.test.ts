import { describe, expect, it, vi } from "vitest";

import { Config } from "../../src/config/loader.js";

function makeConfig(provider: string, model: string, baseUrl?: string): Config {
  return new Config({
    providers: {
      [provider]: {
        api_key: "sk-test",
        ...(baseUrl ? { base_url: baseUrl } : {}),
        models: [{ id: model, context_length: 128_000 }],
      },
    },
  });
}

describe("Config model projection", () => {
  it("preserves custom provider markers from settings through runtime model config", () => {
    const config = new Config({
      providers: {
        deepseek: {
          custom: true,
          base_url: "https://example/v1",
          protocol: "openai-responses",
          api_key: "test-key",
          models: [{ id: "deepseek-chat", context_length: 128_000 }],
        },
      },
    });

    const model = config.getModel("deepseek:deepseek-chat");
    expect(model.custom).toBe(true);
    expect(model.transportProtocol).toBe("responses");
  });

  it("applies the registered Anthropic-compatible base URL for provider 'deepseek'", () => {
    expect(makeConfig("deepseek", "deepseek-chat").getModel("deepseek:deepseek-chat").baseUrl)
      .toBe("https://api.deepseek.com/anthropic");
  });

  it("treats DeepSeek as Anthropic transport with non-encrypted thinking", () => {
    const model = makeConfig("deepseek", "deepseek-chat").getModel("deepseek:deepseek-chat");
    expect(model.transportProtocol).toBe("anthropic");
    expect(model.thinkingEncryption).toBe("none");
    expect(model.sealedSchema).toBeNull();
  });

  it("routes Anthropic models through Anthropic transport, encryption and sealed schema", () => {
    const model = makeConfig("anthropic", "claude-sonnet-4-5").getModel("anthropic:claude-sonnet-4-5");
    expect(model.transportProtocol).toBe("anthropic");
    expect(model.thinkingEncryption).toBe("anthropic");
    expect(model.sealedSchema).toBe("anthropic-messages");
  });

  it("routes OpenAI Codex models through Responses transport and OpenAI encryption", () => {
    const model = makeConfig("openai-codex", "gpt-5.4").getModel("openai-codex:gpt-5.4");
    expect(model.transportProtocol).toBe("responses");
    expect(model.thinkingEncryption).toBe("openai");
  });

  it("projects provider extra and per-model sampling fields", () => {
    const config = new Config({
      providers: {
        deepseek: {
          base_url: "https://relay.example/v1",
          api_key: "sk-test",
          extra: { reasoning_split: true },
          models: [{
            id: "deepseek-chat",
            context_length: 128_000,
            max_output_tokens: 8_000,
            thinking_budget: 4_000,
          }],
        },
      },
    });

    const model = config.getModel("deepseek:deepseek-chat");
    expect(model.temperature).toBe(0);
    expect(model.maxTokens).toBe(8_000);
    expect(model.thinkingBudget).toBe(4_000);
    expect(model.extra).toEqual({ reasoning_split: true });
  });

  it("prefers api_key_env over base_url and falls back to local for keyless local servers", () => {
    vi.stubEnv("RELAY_KEY", "sk-relay");
    try {
      const config = new Config({
        providers: {
          deepseek: {
            base_url: "https://relay.example/v1",
            api_key_env: "RELAY_KEY",
            models: [{ id: "relay-model", context_length: 128_000 }],
          },
          lmstudio: {
            base_url: "http://localhost:1234/v1",
            models: [{ id: "qwen3.5-9b", context_length: 128_000 }],
          },
        },
      });

      expect(config.getModel("deepseek:relay-model").apiKey).toBe("sk-relay");
      expect(config.getModel("deepseek:relay-model").apiKeyRaw).toBe("${RELAY_KEY}");
      expect(config.getModel("lmstudio:qwen3.5-9b").apiKey).toBe("local");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
