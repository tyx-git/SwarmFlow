import { describe, expect, it, vi } from "vitest";

import { Config } from "../../src/config/loader.js";
import { resolveModelSelection } from "../../src/models/selection.js";

vi.mock("../../src/auth/openai/token-store.js", () => ({
  hasOAuthTokens: () => true,
  readOAuthAccessToken: () => "provider-token",
}));

function makeSession(provider = "openai-codex", model = "gpt-5.4"): any {
  return {
    config: new Config({}),
    primaryAgent: {
      modelConfig: {
        name: `${provider}:${model}`,
        provider,
        model,
        apiKey: "provider-token",
      },
    },
  };
}

describe("runtime model resolution", () => {
  it("resolves a provider model target through the normal model selector", () => {
    const session = makeSession();
    const resolved = resolveModelSelection(session, "openai-codex:gpt-5.3-codex");
    expect(resolved.selectedConfigName).toBe("openai-codex:gpt-5.3-codex");
    expect(resolved.modelProvider).toBe("openai-codex");
    expect(resolved.modelId).toBe("gpt-5.3-codex");
    expect(resolved.runtimeCreated).toBe(true);
    expect(session.config.settings.providers["openai-codex"].models).toEqual([
      { id: "gpt-5.3-codex", context_length: 128_000, web_search: false },
    ]);
  });

  it("rejects unknown providers without a dotenv key", () => {
    const session = makeSession("local-relay", "relay-model");
    expect(() => resolveModelSelection(session, "local-relay:relay-model"))
      .toThrow(/Set LOCAL_RELAY_API_KEY in ~\/\.swarmflow\/\.env/);
  });
});
