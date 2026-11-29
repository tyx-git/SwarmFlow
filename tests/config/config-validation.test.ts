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

  it("applies the global Moonshot Anthropic base URL for provider 'kimi'", () => {
    expect(makeConfig("kimi", "kimi-k2.5").getModel("kimi:kimi-k2.5").baseUrl)
      .toBe("https://api.moonshot.ai/anthropic");
  });

  it("applies the shared coding endpoint base URL for provider 'kimi-code'", () => {
    expect(makeConfig("kimi-code", "kimi-k2.5").getModel("kimi-code:kimi-k2.5").baseUrl)
      .toBe("https://api.kimi.com/coding");
  });

  it("applies the documented DashScope Responses base URLs for direct Qwen providers", () => {
    const cases = [
      ["qwen", "https://dashscope.aliyuncs.com/api/v2/apps/protocols/compatible-mode/v1"],
      ["qwen-intl", "https://dashscope-intl.aliyuncs.com/api/v2/apps/protocols/compatible-mode/v1"],
      ["qwen-us", "https://dashscope-us.aliyuncs.com/api/v2/apps/protocols/compatible-mode/v1"],
    ] as const;

    for (const [provider, baseUrl] of cases) {
      expect(makeConfig(provider, "qwen3.7-max").getModel(`${provider}:qwen3.7-max`).baseUrl)
        .toBe(baseUrl);
    }
  });

  it("treats Kimi as Anthropic transport with non-encrypted thinking", () => {
    const model = makeConfig("kimi", "kimi-k2.5").getModel("kimi:kimi-k2.5");
    expect(model.transportProtocol).toBe("anthropic");
    expect(model.thinkingEncryption).toBe("none");
  });

  it("treats Qwen as Responses transport with non-encrypted thinking", () => {
    const model = makeConfig("qwen-intl", "qwen3.6-plus").getModel("qwen-intl:qwen3.6-plus");
    expect(model.transportProtocol).toBe("responses");
    expect(model.thinkingEncryption).toBe("none");
  });

  it("treats OpenRouter Claude models as chat transport with Anthropic-encrypted thinking", () => {
    const model = makeConfig("openrouter", "anthropic/claude-sonnet-4.6")
      .getModel("openrouter:anthropic/claude-sonnet-4.6");
    expect(model.transportProtocol).toBe("chat");
    expect(model.thinkingEncryption).toBe("anthropic");
  });

  it("treats OpenRouter GPT models as chat transport with OpenAI-encrypted thinking", () => {
    const model = makeConfig("openrouter", "openai/gpt-5.4")
      .getModel("openrouter:openai/gpt-5.4");
    expect(model.transportProtocol).toBe("chat");
    expect(model.thinkingEncryption).toBe("openai");
  });

  it("routes Copilot Claude models through Anthropic transport and encryption", () => {
    const model = makeConfig("copilot", "claude-sonnet-4.6", "https://api.githubcopilot.com")
      .getModel("copilot:claude-sonnet-4.6");
    expect(model.transportProtocol).toBe("anthropic");
    expect(model.thinkingEncryption).toBe("anthropic");
  });

  it("routes Copilot GPT models through Responses transport and OpenAI encryption", () => {
    const model = makeConfig("copilot", "gpt-5.4", "https://api.githubcopilot.com")
      .getModel("copilot:gpt-5.4");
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
