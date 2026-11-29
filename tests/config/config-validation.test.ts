import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config } from "../../src/config/loader.js";
import { setDotenvKey, unsetDotenvKey } from "../../src/lifecycle/dotenv.js";
import { providerApiKeyName } from "../../src/providers/provider-specs.js";

vi.mock("../../src/auth/openai/token-store.js", () => ({
  hasOAuthTokens: () => true,
  readOAuthAccessToken: () => "oauth-token",
}));

let homeDir: string;
const registeredKeys: string[] = [];

function registerKey(key: string, value: string): void {
  setDotenvKey(key, value, homeDir);
  registeredKeys.push(key);
}

function makeConfig(provider: string, model: string, baseUrl?: string): Config {
  registerKey(providerApiKeyName(provider), "sk-test");
  return new Config({
    providers: {
      [provider]: {
        ...(baseUrl ? { base_url: baseUrl } : {}),
        models: [{ id: model, context_length: 128_000 }],
      },
    },
  });
}

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "sf-config-validation-"));
});

afterEach(() => {
  for (const key of registeredKeys.splice(0)) unsetDotenvKey(key, homeDir);
  rmSync(homeDir, { recursive: true, force: true });
});

describe("Config model projection", () => {
  it("preserves custom provider markers from settings through runtime model config", () => {
    registerKey("DEEPSEEK_API_KEY", "test-key");
    const config = new Config({
      providers: {
        deepseek: {
          custom: true,
          base_url: "https://example/v1",
          protocol: "openai-responses",
          models: [{ id: "deepseek-chat", context_length: 128_000 }],
        },
      },
    });

    const model = config.getModel("deepseek:deepseek-chat");
    expect(model.custom).toBe(true);
    expect(model.transportProtocol).toBe("responses");
    expect(model.apiKeySource).toBe("dotenv");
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
    expect(model.apiKeySource).toBe("oauth");
  });

  it("projects provider extra and per-model sampling fields", () => {
    registerKey("DEEPSEEK_API_KEY", "sk-test");
    const config = new Config({
      providers: {
        deepseek: {
          base_url: "https://relay.example/v1",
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

  it("reads keys only from the .env registry and treats keyless local servers as local", () => {
    registerKey("DEEPSEEK_API_KEY", "sk-dotenv");
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-shell");
    try {
      const config = new Config({
        providers: {
          deepseek: {
            base_url: "https://relay.example/v1",
            models: [{ id: "relay-model", context_length: 128_000 }],
          },
          lmstudio: {
            base_url: "http://localhost:1234/v1",
            models: [{ id: "qwen3.5-9b", context_length: 128_000 }],
          },
        },
      });

      const relay = config.getModel("deepseek:relay-model");
      expect(relay.apiKey).toBe("sk-dotenv");
      expect(relay.apiKeyName).toBe("DEEPSEEK_API_KEY");
      expect(relay.apiKeySource).toBe("dotenv");
      expect(config.getModel("lmstudio:qwen3.5-9b").apiKey).toBe("local");
      expect(config.getModel("lmstudio:qwen3.5-9b").apiKeySource).toBe("local");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
