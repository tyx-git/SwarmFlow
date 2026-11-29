import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Config } from "../../src/config/loader.js";
import {
  detectManagedCredentialCandidates,
  hasAnyManagedCredential,
  hasManagedCredential,
  isManagedProvider,
  providerCredentialKind,
} from "../../src/config/managed-provider-credentials.js";

const ENV_VARS = [
  "DEEPSEEK_API_KEY",
  "SWARMFLOW_DEEPSEEK_API_KEY",
];

const savedEnv = new Map<string, string | undefined>();

describe("managed provider credentials", () => {
  beforeEach(() => {
    savedEnv.clear();
    for (const envVar of ENV_VARS) {
      savedEnv.set(envVar, process.env[envVar]);
      delete process.env[envVar];
    }
  });

  afterEach(() => {
    for (const [envVar, value] of savedEnv.entries()) {
      if (value === undefined) {
        delete process.env[envVar];
      } else {
        process.env[envVar] = value;
      }
    }
    savedEnv.clear();
  });

  it("auto-registers managed provider models from SwarmFlow env slots", () => {
    process.env["SWARMFLOW_DEEPSEEK_API_KEY"] = "deepseek-secret";

    const cfg = new Config({
      providers: {
        deepseek: {
          models: [
            { id: "deepseek-chat", context_length: 128_000 },
          ],
        },
      },
    });

    expect(cfg.modelNames).toContain("deepseek:deepseek-chat");
    expect(cfg.getModel("deepseek:deepseek-chat").apiKey).toBe("deepseek-secret");
    expect(hasManagedCredential("deepseek")).toBe(true);
    expect(hasAnyManagedCredential()).toBe(true);
  });

  it("treats external DeepSeek keys as import candidates, not runtime credentials", () => {
    process.env["DEEPSEEK_API_KEY"] = "deepseek-external-secret";

    expect(detectManagedCredentialCandidates("deepseek")).toEqual([
      { envVar: "DEEPSEEK_API_KEY", value: "deepseek-external-secret" },
    ]);
    expect(hasManagedCredential("deepseek")).toBe(false);

    const cfg = new Config({
      providers: { deepseek: { models: [{ id: "deepseek-chat", context_length: 128_000 }] } },
    });

    expect(() => cfg.getModel("deepseek:deepseek-chat")).toThrow(
      /SWARMFLOW_DEEPSEEK_API_KEY/,
    );
  });

  it("keeps managed credential slots provider-specific", () => {
    expect(isManagedProvider("deepseek")).toBe(true);
    expect(providerCredentialKind("deepseek")).toBe("managed");
    expect(providerCredentialKind("anthropic")).toBe("env");
    expect(providerCredentialKind("openai-codex")).toBe("oauth");
    expect(providerCredentialKind("ollama")).toBe("local");
    expect(providerCredentialKind("custom-relay")).toBeUndefined();
  });
});
