import { describe, expect, it } from "vitest";

import { Config } from "../../src/config/loader.js";
import type { SwarmflowSettings } from "../../src/config/settings/types.js";

describe("settings base URL normalization", () => {
  function modelBaseUrl(settings: SwarmflowSettings, name: string): string | undefined {
    return new Config(settings).getModel(name).baseUrl;
  }

  it("adds the /v1 version root to a legacy openai-responses base URL", () => {
    expect(modelBaseUrl({
      providers: {
        niko: {
          custom: true,
          base_url: "https://jp.example.xyz",
          protocol: "openai-responses",
          api_key: "test-key",
          models: [{ id: "deepseek-v4.1-flash", context_length: 128_000 }],
        },
      },
    }, "niko:deepseek-v4.1-flash")).toBe("https://jp.example.xyz/v1");
  });

  it("adds /v1 for a local server entry that stores no protocol", () => {
    expect(modelBaseUrl({
      providers: {
        lmstudio: {
          base_url: "http://127.0.0.1:1234",
          models: [{ id: "qwen2.5", context_length: 128_000 }],
        },
      },
    }, "lmstudio:qwen2.5")).toBe("http://127.0.0.1:1234/v1");
  });

  it("trims a stored full responses endpoint back to its base URL", () => {
    expect(modelBaseUrl({
      providers: {
        niko: {
          custom: true,
          base_url: "https://jp.example.xyz/v1/responses",
          protocol: "openai-responses",
          api_key: "test-key",
          models: [{ id: "m", context_length: 128_000 }],
        },
      },
    }, "niko:m")).toBe("https://jp.example.xyz/v1");
  });

  it("leaves an already normalized base URL untouched", () => {
    expect(modelBaseUrl({
      providers: {
        router: {
          custom: true,
          base_url: "https://router.example.com/api/v1",
          protocol: "openai-chat",
          api_key: "test-key",
          models: [{ id: "m", context_length: 128_000 }],
        },
      },
    }, "router:m")).toBe("https://router.example.com/api/v1");
  });

  it("strips the version root for anthropic entries because the SDK appends /v1/messages", () => {
    expect(modelBaseUrl({
      providers: {
        proxy: {
          custom: true,
          base_url: "https://proxy.example.xyz/v1",
          protocol: "anthropic",
          models: [{ id: "claude-x", context_length: 128_000 }],
        },
      },
    }, "proxy:claude-x")).toBe("https://proxy.example.xyz");
  });
});
