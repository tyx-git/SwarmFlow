import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config } from "../../src/config/loader.js";
import { loadGlobalSettings, mergeSettings, parseSettingsOverrides, saveSettings } from "../../src/config/settings/io.js";
import { setDotenvKey, unsetDotenvKey } from "../../src/lifecycle/dotenv.js";

vi.mock("../../src/auth/openai/token-store.js", () => ({
  hasOAuthTokens: () => true,
  readOAuthAccessToken: () => "oauth-token",
}));

describe("Config preference-backed models", () => {
  it("marks openai-codex models as oauth-backed", () => {
    const config = new Config({
      providers: {
        "openai-codex": {
          models: [
            { id: "gpt-5.2-codex", context_length: 400_000 },
            { id: "gpt-5.4", context_length: 1_050_000 },
          ],
        },
      },
    });

    expect(config.modelNames).toContain("openai-codex:gpt-5.2-codex");
    expect(config.listModelEntries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "openai-codex:gpt-5.2-codex",
          provider: "openai-codex",
          model: "gpt-5.2-codex",
          apiKeySource: "oauth",
          hasResolvedApiKey: true,
        }),
        expect.objectContaining({
          name: "openai-codex:gpt-5.4",
          apiKeySource: "oauth",
          hasResolvedApiKey: true,
        }),
      ]),
    );
  });

  it("refreshes cached models after a settings update", () => {
    const home = mkdtempSync(join(tmpdir(), "swarmflow-config-prefs-"));
    try {
      setDotenvKey("DEEPSEEK_API_KEY", "key-one", home);
      const config = new Config({
        providers: {
          deepseek: {
            models: [{ id: "deepseek-chat", context_length: 128_000 }],
          },
        },
      });

      expect(config.getModel("deepseek:deepseek-chat").apiKey).toBe("key-one");

      setDotenvKey("DEEPSEEK_API_KEY", "key-two", home);
      config.updateSettings({});
      expect(config.getModel("deepseek:deepseek-chat").apiKey).toBe("key-two");
    } finally {
      unsetDotenvKey("DEEPSEEK_API_KEY", home);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("process settings overrides", () => {
  it("parses context budget override and applies it above settings", () => {
    const settings = mergeSettings(
      { context_budget_percent: 80, thinking_level: "medium" },
      parseSettingsOverrides(["context_budget_percent=50"]),
    );

    expect(settings.context_budget_percent).toBe(50);
    expect(settings.thinking_level).toBe("medium");
  });
});

describe("fork prompt cache setting", () => {
  it("persists fork_inherit_prompt_cache_key and lets local settings override", () => {
    const home = mkdtempSync(join(tmpdir(), "swarmflow-fork-setting-"));
    try {
      saveSettings(
        { fork_inherit_prompt_cache_key: true },
        join(home, "settings.json"),
      );
      expect(loadGlobalSettings(home).fork_inherit_prompt_cache_key).toBe(true);

      const merged = mergeSettings(
        { fork_inherit_prompt_cache_key: true },
        { fork_inherit_prompt_cache_key: false },
      );
      expect(merged.fork_inherit_prompt_cache_key).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
