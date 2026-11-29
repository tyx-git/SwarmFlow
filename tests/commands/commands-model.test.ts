import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDefaultRegistry } from "../../src/commands/registration.js";
import type { CommandContext } from "../../src/commands/types.js";
import { Config } from "../../src/config/loader.js";
import { loadDotenv, setDotenvKey } from "../../src/lifecycle/dotenv.js";

const MODEL_TEST_ENV_VARS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
];

const savedModelTestEnv = new Map<string, string | undefined>();

/** 清空 dotenv 注册表：指向一个不存在的 home。 */
function clearDotenvRegistry(): void {
  loadDotenv(join(tmpdir(), "swarmflow-model-no-home"));
}

/** 把密钥写入临时 home 的 .env 并加载到注册表。 */
function seedEnv(homeDir: string, entries: Record<string, string>): void {
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${value}`).join("\n");
  writeFileSync(join(homeDir, ".env"), `${lines}\n`);
  loadDotenv(homeDir);
}

function makeContext(
  registry: ReturnType<typeof buildDefaultRegistry>,
  session: Record<string, unknown>,
  swarmflowHomeDir?: string,
): CommandContext {
  return {
    session,
    showMessage: vi.fn(),
    swarmflowHomeDir,
    autoSave: vi.fn(),
    resetUiState: vi.fn(),
    commandRegistry: registry,
  };
}

describe("/model command", () => {
  beforeEach(() => {
    savedModelTestEnv.clear();
    for (const envVar of MODEL_TEST_ENV_VARS) {
      savedModelTestEnv.set(envVar, process.env[envVar]);
      delete process.env[envVar];
    }
  });

  afterEach(() => {
    clearDotenvRegistry();
    for (const [envVar, value] of savedModelTestEnv.entries()) {
      if (value === undefined) {
        delete process.env[envVar];
      } else {
        process.env[envVar] = value;
      }
    }
    savedModelTestEnv.clear();
  });

  it("is the only model-depth entry point and uses an inline picker", () => {
    const registry = buildDefaultRegistry();
    const model = registry.lookup("/model");

    expect(model).toBeTruthy();
    expect(model?.picker?.inputArea).toBe(true);
    expect(registry.lookup("/effort")).toBeUndefined();
    expect(registry.getAll().some((command) => command.name === "/effort")).toBe(false);
    expect(registry.lookup("/agents")?.picker?.inputArea).toBe(true);
    expect(registry.lookup("/agents")?.picker?.mode).toBe("single");
  });

  it.each(["queen", "scout", "worker", "reviewer"])(
    "saves /agents model and thinking depth for the %s role",
    async (role) => {
      process.env["OPENAI_API_KEY"] = "sk-openai";
      const registry = buildDefaultRegistry();
      const cmd = registry.lookup("/agents");
      expect(cmd).toBeTruthy();

      const save = vi.fn();
      const promptCommandPicker = vi.fn()
        .mockResolvedValueOnce({ value: "my-openai" })
        .mockResolvedValueOnce({ value: "high" });
      const session: any = {
        config: {
          modelNames: ["my-openai"],
          getModel: () => ({
            name: "my-openai",
            provider: "openai",
            model: "gpt-5.4",
            apiKey: "sk-openai",
          }),
          listModelEntries: () => ([{
            name: "my-openai",
            provider: "openai",
            model: "gpt-5.4",
            hasResolvedApiKey: true,
          }]),
        },
        primaryAgent: { modelConfig: { name: "primary", provider: "anthropic", model: "claude" } },
        thinkingLevel: "medium",
        getSubagentSettings: () => undefined,
        setSubagentSettings: save,
      };

      await cmd!.handler({
        ...makeContext(registry, session),
        promptCommandPicker,
      }, role);

      expect(promptCommandPicker).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledWith({
        version: 1,
        roles: {
          [role]: {
            config_name: "my-openai",
            provider: "openai",
            selection_key: "gpt-5.4",
            model_id: "gpt-5.4",
            thinking_level: "high",
          },
        },
      });
      expect(session.primaryAgent.modelConfig.provider).toBe("anthropic");
      expect(session.switchModel).toBeUndefined();
    },
  );

  it("lists all roles with Queen inheritance and opens each selection stage inline", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/agents");
    const session: any = {
      primaryAgent: { modelConfig: { provider: "openai", model: "gpt-5.4" } },
      getSubagentSettings: () => undefined,
    };
    const options = cmd!.options!({ session });
    expect(options.map((option) => option.value)).toEqual([
      "queen", "scout", "worker", "reviewer",
    ]);
    expect(options.find((option) => option.value === "scout")?.label).toMatch(/(?:继承 Queen 当前模型|Inherit Queen current model) \(openai\/gpt-5\.4 off\)/);

    const saves = vi.fn();
    const picker = vi.fn()
      .mockResolvedValueOnce({ value: "reviewer" })
      .mockResolvedValueOnce({ value: "my-openai" })
      .mockResolvedValueOnce({ value: "high" });
    const configuredSession: any = {
      config: {
        modelNames: ["my-openai"],
        getModel: () => ({ name: "my-openai", provider: "openai", model: "gpt-5.4", apiKey: "sk-openai" }),
        listModelEntries: () => [{ name: "my-openai", provider: "openai", model: "gpt-5.4", apiKeySource: "dotenv", apiKeyName: "OPENAI_API_KEY", hasResolvedApiKey: true }],
      },
      primaryAgent: { modelConfig: { provider: "anthropic", model: "claude" } },
      getSubagentSettings: () => undefined,
      setSubagentSettings: saves,
    };
    await cmd!.handler({ ...makeContext(registry, configuredSession), promptCommandPicker: picker }, "");

    expect(picker).toHaveBeenCalledTimes(3);
    expect(picker.mock.calls.every(([, presentation]) => presentation?.inputArea === true)).toBe(true);
    const pickerTitles = picker.mock.calls.map(([, presentation]) => presentation?.title ?? "");
    expect(pickerTitles[0]).toMatch(/选择角色|Select role/);
    expect(pickerTitles[1]).toMatch(/选择供应商和模型|Select provider and model/);
    expect(pickerTitles[2]).toMatch(/思考深度|Thinking depth/);
    expect(saves).toHaveBeenCalledWith(expect.objectContaining({
      version: 1,
      roles: { reviewer: expect.objectContaining({ model_id: "gpt-5.4", thinking_level: "high" }) },
    }));
  });

  it("shows an unresolved configured role in the picker instead of presenting it as inherited", () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/agents");
    const options = cmd!.options!({
      session: {
        primaryAgent: { modelConfig: { provider: "openai", model: "gpt-5.4" } },
        config: {
          modelNames: [],
          listModelEntries: () => [],
          getModel: () => { throw new Error("missing configured model"); },
        },
        getSubagentSettings: () => ({
          version: 1,
          roles: {
            scout: {
              config_name: "removed-model",
              provider: "unknown-provider",
              selection_key: "removed-model",
              model_id: "removed-model",
              thinking_level: "high",
            },
          },
        }),
      },
    });

    const scout = options.find((option) => option.value === "scout");
    expect(scout?.label).toMatch(/model unavailable|模型不可用/i);
    expect(scout?.detail).toContain("scout");
  });

  it.each([
    { stage: "role", values: [undefined] },
    { stage: "model", values: ["scout", undefined] },
    { stage: "thinking depth", values: ["scout", "my-openai", undefined] },
  ])("cancelling the /agents $stage step leaves existing role settings untouched", async ({ values }) => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/agents");
    const existing = {
      version: 1 as const,
      roles: {
        scout: {
          config_name: "saved-model",
          provider: "anthropic",
          selection_key: "claude-sonnet-4-6",
          model_id: "claude-sonnet-4-6",
          thinking_level: "medium",
        },
      },
    };
    const save = vi.fn();
    const prompt = vi.fn();
    values.forEach((value) => prompt.mockResolvedValueOnce(value ? { value } : undefined));
    const session: any = {
      config: {
        modelNames: ["my-openai"],
        getModel: () => ({ name: "my-openai", provider: "openai", model: "gpt-5.4", apiKey: "sk-openai" }),
        listModelEntries: () => [{ name: "my-openai", provider: "openai", model: "gpt-5.4", apiKeySource: "dotenv", apiKeyName: "OPENAI_API_KEY", hasResolvedApiKey: true }],
      },
      primaryAgent: { modelConfig: { provider: "anthropic", model: "claude" } },
      getSubagentSettings: () => existing,
      setSubagentSettings: save,
    };

    await cmd!.handler({ ...makeContext(registry, session), promptCommandPicker: prompt }, "");
    expect(save).not.toHaveBeenCalled();
    expect(existing.roles.scout.model_id).toBe("claude-sonnet-4-6");
  });

  it("persists Queen runtime model definitions with the /model provider settings path without switching the active session", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/agents");
    const tempHome = mkdtempSync(join(tmpdir(), "swarmflow-agents-queen-"));
    seedEnv(tempHome, { ANTHROPIC_API_KEY: "sk-anthropic" });
    const save = vi.fn();
    const switchModel = vi.fn();
    const setPersistedModelSelection = vi.fn();
    const picker = vi.fn()
      .mockResolvedValueOnce({ value: "anthropic:claude-sonnet-4-6-1m" })
      .mockResolvedValueOnce({ value: "high" });
    const session: any = {
      config: {
        modelNames: [],
        listModelEntries: () => [],
        settings: { providers: {} },
        updateSettings: vi.fn(),
      },
      primaryAgent: { modelConfig: { name: "active", provider: "openai", model: "gpt-5.4" } },
      switchModel,
      setPersistedModelSelection,
      getSubagentSettings: () => undefined,
      setSubagentSettings: save,
    };

    try {
      await cmd!.handler({ ...makeContext(registry, session, tempHome), promptCommandPicker: picker }, "queen");
      const providerSettings = JSON.parse(readFileSync(join(tempHome, "settings.json"), "utf8"));
      expect(providerSettings.providers.anthropic.models).toContainEqual(expect.objectContaining({ id: "claude-sonnet-4-6-1m" }));
      expect(save).toHaveBeenCalledWith(expect.objectContaining({
        roles: { queen: expect.objectContaining({ config_name: "anthropic:claude-sonnet-4-6-1m" }) },
      }));
      expect(switchModel).not.toHaveBeenCalled();
      expect(setPersistedModelSelection).not.toHaveBeenCalled();
      expect(session.primaryAgent.modelConfig).toMatchObject({ provider: "openai", model: "gpt-5.4" });
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("registers every option command with the shared input-area picker", () => {
    const registry = buildDefaultRegistry();
    const optionCommands = registry.getAll().filter((command) => command.options);

    expect(optionCommands.length).toBeGreaterThan(0);
    expect(optionCommands.every((command) => command.picker?.inputArea === true)).toBe(true);
    expect(registry.lookup("/skills")?.picker?.mode).toBe("toggle");
    expect(registry.lookup("/skills-manager")).toBeUndefined();
    expect(registry.lookup("/model")?.picker?.mode).toBe("single");
  });

  it("opens thinking depth as an inline picker after switching models", async () => {
    process.env["OPENAI_API_KEY"] = "sk-openai";
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();

    const promptCommandPicker = vi.fn(async (
      _options: Array<{ label: string; value: string }>,
      config?: { inputArea?: boolean },
    ) => {
      expect(config?.inputArea).toBe(true);
      return { value: "high" };
    });
    const switchModel = vi.fn();
    const session: any = {
      config: {
        modelNames: ["my-openai"],
        getModel: () => ({
          name: "my-openai",
          provider: "openai",
          model: "gpt-5.4",
          apiKey: "sk-openai",
        }),
        listModelEntries: () => ([
          {
            name: "my-openai",
            provider: "openai",
            model: "gpt-5.4",
            hasResolvedApiKey: true,
          },
        ]),
      },
      switchModel: (name: string) => {
        switchModel(name);
        session.primaryAgent.modelConfig = {
          name,
          provider: "openai",
          model: "gpt-5.4",
          apiKey: "sk-openai",
        };
      },
      setPersistedModelSelection: vi.fn(),
      getGlobalPreferences: () => ({
        modelConfigName: "my-openai",
        modelProvider: "openai",
        modelSelectionKey: "gpt-5.4",
        modelId: "gpt-5.4",
        thinkingLevel: session.thinkingLevel ?? "none",
      }),
      primaryAgent: {
        modelConfig: {
          name: "my-openai",
          provider: "openai",
          model: "gpt-5.4",
          apiKey: "sk-openai",
        },
      },
      thinkingLevel: "none",
    };

    const ctx = {
      ...makeContext(registry, session),
      promptCommandPicker,
    };
    await cmd!.handler(ctx, "my-openai");

    expect(switchModel).toHaveBeenCalledWith("my-openai");
    expect(promptCommandPicker).toHaveBeenCalledTimes(1);
    expect(session.thinkingLevel).toBe("high");
  });

  it("keeps the completed model switch when thinking depth is cancelled", async () => {
    process.env["OPENAI_API_KEY"] = "sk-openai";
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();

    const switchModel = vi.fn();
    const session: any = {
      config: {
        modelNames: ["my-openai"],
        getModel: () => ({
          name: "my-openai",
          provider: "openai",
          model: "gpt-5.4",
          apiKey: "sk-openai",
        }),
        listModelEntries: () => ([
          {
            name: "my-openai",
            provider: "openai",
            model: "gpt-5.4",
            hasResolvedApiKey: true,
          },
        ]),
      },
      switchModel: (name: string) => {
        switchModel(name);
        session.primaryAgent.modelConfig = {
          name,
          provider: "openai",
          model: "gpt-5.4",
          apiKey: "sk-openai",
        };
      },
      setPersistedModelSelection: vi.fn(),
      getGlobalPreferences: () => ({
        modelConfigName: "my-openai",
        modelProvider: "openai",
        modelSelectionKey: "gpt-5.4",
        modelId: "gpt-5.4",
        thinkingLevel: session.thinkingLevel ?? "none",
      }),
      primaryAgent: {
        modelConfig: {
          name: "old-model",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "sk-anthropic",
        },
      },
      thinkingLevel: "medium",
    };

    const promptCommandPicker = vi.fn(async () => undefined);
    const ctx = {
      ...makeContext(registry, session),
      promptCommandPicker,
    };
    await cmd!.handler(ctx, "my-openai");

    expect(switchModel).toHaveBeenCalledWith("my-openai");
    expect(session.primaryAgent.modelConfig.name).toBe("my-openai");
    expect(promptCommandPicker).toHaveBeenCalledTimes(1);
  });

  it("still opens thinking depth for an unknown custom model", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();

    const promptCommandPicker = vi.fn(async () => ({ value: "high" }));
    const session: any = {
      config: {
        modelNames: ["jucode:gpt-5"],
        getModel: () => ({
          name: "jucode:gpt-5",
          provider: "jucode",
          model: "gpt-5",
          apiKey: "sk-jucode",
        }),
        listModelEntries: () => ([
          {
            name: "jucode:gpt-5",
            provider: "jucode",
            model: "gpt-5",
            hasResolvedApiKey: true,
          },
        ]),
      },
      switchModel: vi.fn(),
      setPersistedModelSelection: vi.fn(),
      getGlobalPreferences: () => ({ thinkingLevel: session.thinkingLevel ?? "none" }),
      primaryAgent: {
        modelConfig: {
          name: "jucode:gpt-5",
          provider: "jucode",
          model: "gpt-5",
          apiKey: "sk-jucode",
        },
      },
      thinkingLevel: "none",
    };
    const ctx = { ...makeContext(registry, session), promptCommandPicker };

    await cmd!.handler(ctx, "jucode:gpt-5");

    expect(promptCommandPicker).toHaveBeenCalledTimes(1);
    expect(promptCommandPicker.mock.calls[0]?.[1]).toMatchObject({ inputArea: true });
  });

  it("uses thinking_levels from settings.json without filtering or reordering", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "swarmflow-thinking-levels-"));
    const swarmflowHome = join(tempHome, ".swarmflow");
    mkdirSync(swarmflowHome, { recursive: true });
    writeFileSync(join(swarmflowHome, "settings.json"), JSON.stringify({
      thinking_levels: ["off", "max", "vendor_custom"],
    }));

    try {
      const registry = buildDefaultRegistry();
      const cmd = registry.lookup("/model");
      expect(cmd).toBeTruthy();
      const promptCommandPicker = vi.fn(async (options: Array<{ value: string }>) => {
        expect(options.map((option) => option.value)).toEqual(["off", "max", "vendor_custom"]);
        return { value: "vendor_custom" };
      });
      const session: any = {
        config: {
          modelNames: ["custom-model"],
          getModel: () => ({ name: "custom-model", provider: "custom", model: "model", apiKey: "key" }),
          listModelEntries: () => ([{
            name: "custom-model",
            provider: "custom",
            model: "model",
            hasResolvedApiKey: true,
          }]),
        },
        switchModel: vi.fn(),
        setPersistedModelSelection: vi.fn(),
        getGlobalPreferences: () => ({ thinkingLevel: session.thinkingLevel ?? "off" }),
        primaryAgent: { modelConfig: { name: "custom-model", provider: "custom", model: "model", apiKey: "key" } },
        thinkingLevel: "off",
      };
      await cmd!.handler({
        ...makeContext(registry, session, swarmflowHome),
        promptCommandPicker,
      }, "custom-model");
      expect(session.thinkingLevel).toBe("vendor_custom");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("does not show built-in models when no models have been added", () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd?.options).toBeTruthy();

    const session = {
      config: {
        modelNames: [],
        listModelEntries: () => [],
      },
      primaryAgent: {
        modelConfig: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "sk-anthropic",
        },
      },
    };

    expect(cmd!.options!({ session })).toEqual([]);
  });

  it("does not show provider preference presets as registered models", () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd?.options).toBeTruthy();

    const config = new Config({});
    const session = {
      config,
      primaryAgent: {
        modelConfig: {
          provider: "openai",
          model: "gpt-5.4",
          apiKey: "sk-openai",
        },
      },
    };

    expect(config.listModelEntries()).toEqual([]);
    expect(cmd!.options!({ session })).toEqual([]);
  });

  it("shows only registered models and groups them by provider", () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd?.options).toBeTruthy();

    const session = {
      config: {
        modelNames: ["my-claude", "my-deepseek"],
        listModelEntries: () => ([
          {
            name: "my-claude",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            hasResolvedApiKey: true,
          },
          {
            name: "my-openai",
            provider: "openai",
            model: "gpt-5.4",
            hasResolvedApiKey: false,
          },
          {
            name: "my-deepseek",
            provider: "deepseek",
            model: "deepseek-chat",
            hasResolvedApiKey: true,
          },
        ]),
      },
      primaryAgent: {
        modelConfig: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "sk-anthropic",
        },
      },
    };

    const opts = cmd!.options!({ session });
    const anthropic = opts.find((o) => o.value === "anthropic");
    const openai = opts.find((o) => o.value === "openai");
    const deepseek = opts.find((o) => o.value === "deepseek");

    expect(anthropic).toBeTruthy();
    expect(openai).toBeTruthy();
    expect(deepseek).toBeTruthy();
    expect(opts.find((o) => o.value === "qwen")).toBeUndefined();
    expect(anthropic!.children).toHaveLength(1);
    expect(anthropic!.children?.some((c) => c.value === "anthropic:claude-sonnet-4-6")).toBe(true);
    expect(anthropic!.children?.some((c) => c.value === "anthropic:claude-haiku-4-5")).toBe(false);
    expect(openai!.children).toHaveLength(1);
    expect(openai!.children?.some((c) => c.value === "openai:gpt-5.4")).toBe(true);
    expect(openai!.children?.some((c) => c.value === "openai:gpt-5.2")).toBe(false);
    expect(deepseek!.children).toHaveLength(1);
    expect(deepseek!.children?.some((c) => c.value === "deepseek:deepseek-chat")).toBe(true);
    expect(deepseek!.children?.some((c) => c.value === "deepseek:deepseek-reasoner")).toBe(false);
  });

  it("marks models whose managed credential slot is unresolved as key missing", () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd?.options).toBeTruthy();

    const session = {
      config: {
        modelNames: ["my-claude", "my-deepseek"],
        listModelEntries: () => ([
          {
            name: "my-claude",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            hasResolvedApiKey: true,
          },
          {
            name: "my-deepseek",
            provider: "deepseek",
            model: "deepseek-chat",
            hasResolvedApiKey: false,
          },
        ]),
      },
      primaryAgent: {
        modelConfig: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "sk-anthropic",
        },
      },
    };

    const opts = cmd!.options!({ session });
    const anthropic = opts.find((o) => o.value === "anthropic");
    const deepseek = opts.find((o) => o.value === "deepseek");

    expect(anthropic).toBeTruthy();
    expect(deepseek).toBeTruthy();
    expect(anthropic!.children?.some((c) => c.label.includes("key missing"))).toBe(false);
    expect(deepseek!.children?.every((c) => c.label.includes("key missing"))).toBe(true);
  });

  it("blocks switching to provider:model when provider API key is missing", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();

    const switchModel = vi.fn();
    const session = {
      config: {
        modelNames: ["my-claude"],
        listModelEntries: () => ([
          {
            name: "my-claude",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            hasResolvedApiKey: true,
          },
        ]),
      },
      switchModel,
      resetForNewSession: vi.fn(),
      primaryAgent: {
        modelConfig: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          apiKey: "sk-anthropic",
        },
      },
    };

    const ctx = makeContext(registry, session);
    await cmd!.handler(ctx, "openai:gpt-5.4");

    const rendered = (ctx.showMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(rendered).toContain("Missing API key for provider 'openai'");
    expect(switchModel).not.toHaveBeenCalled();
  });

  it("prompts for a provider key during /model and switches after pasting one", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "swarmflow-model-home-"));
    const swarmflowHome = join(tempHome, ".swarmflow");
    mkdirSync(swarmflowHome, { recursive: true });

    try {
      const registry = buildDefaultRegistry();
      const cmd = registry.lookup("/model");
      expect(cmd).toBeTruthy();

      const updateSettings = vi.fn();
      const switchModel = vi.fn();
      const resetForNewSession = vi.fn();
      const promptSelect = vi.fn(async () => "paste");
      const promptSecret = vi.fn(async () => "deepseek-detected");
      const session = {
        config: {
          modelNames: [],
          listModelEntries: () => [],
          settings: { providers: {} },
          updateSettings,
        },
        switchModel: (name: string) => {
          switchModel(name);
          (session.primaryAgent as any).modelConfig = {
            name,
            provider: "deepseek",
            model: "deepseek-chat",
            contextLength: 128000,
            apiKey: "deepseek-detected",
          };
        },
        resetForNewSession,
        primaryAgent: {
          modelConfig: {
            name: "my-claude",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            contextLength: 200000,
            apiKey: "sk-anthropic",
          },
        },
      };

      const ctx = {
        ...makeContext(registry, session, swarmflowHome),
        promptSelect,
        promptSecret,
      };

      await cmd!.handler(ctx, "deepseek:deepseek-chat");

      expect(promptSelect).toHaveBeenCalledTimes(1);
      expect(promptSecret).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(swarmflowHome, ".env"), "utf-8")).toContain(
        "DEEPSEEK_API_KEY=deepseek-detected",
      );
      expect(updateSettings).toHaveBeenCalledWith({
        providers: {
          deepseek: {
            models: [{ id: "deepseek-chat", context_length: 128_000, web_search: false }],
          },
        },
      });
      expect(switchModel).toHaveBeenCalledWith("deepseek:deepseek-chat");
      expect(resetForNewSession).not.toHaveBeenCalled();
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("rejects inline API key syntax and asks the user to use init or the picker", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();

    const updateSettings = vi.fn();
    const switchModel = vi.fn();
    const resetForNewSession = vi.fn();
    const session = {
      config: {
        modelNames: [],
        listModelEntries: () => [],
        settings: { providers: {} },
        updateSettings,
      },
      switchModel: (name: string) => {
        switchModel(name);
        (session.primaryAgent as any).modelConfig = {
          name,
          provider: "openai",
          model: "gpt-5.2-codex",
          contextLength: 400000,
          apiKey: "sk-inline",
        };
      },
      resetForNewSession,
      primaryAgent: {
        modelConfig: {
          name: "my-claude",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          contextLength: 200000,
          apiKey: "sk-anthropic",
        },
      },
    };

    const ctx = makeContext(registry, session);
    await cmd!.handler(ctx, "openai:gpt-5.2-codex key=sk-inline");

    const rendered = (ctx.showMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(rendered).toContain("Inline API keys in `/model` are no longer supported.");
    expect(updateSettings).not.toHaveBeenCalled();
    expect(switchModel).not.toHaveBeenCalled();
    expect(resetForNewSession).not.toHaveBeenCalled();
  });

  it("preserves configured settings and writes model selection state after model switch", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();

    const tempHome = mkdtempSync(join(tmpdir(), "swarmflow-model-home-"));
    const swarmflowHome = join(tempHome, ".swarmflow");
    mkdirSync(join(swarmflowHome, "state"), { recursive: true });
    writeFileSync(join(swarmflowHome, "settings.json"), JSON.stringify({
      providers: {
        anthropic: {},
        lmstudio: {
          base_url: "http://localhost:1234/v1",
          models: [{ id: "qwen/qwen3.5-9b", context_length: 260000 }],
        },
      },
      context_budget_percent: 75,
    }, null, 2));
    seedEnv(swarmflowHome, { DEEPSEEK_API_KEY: "deepseek-test-key" });

    try {
      const switchModel = vi.fn();
      const resetForNewSession = vi.fn();

      const session = {
        config: {
          modelNames: [],
          listModelEntries: () => [],
          settings: { providers: {} },
          updateSettings: vi.fn(),
        },
        switchModel: (name: string) => {
          switchModel(name);
          (session.primaryAgent as any).modelConfig = {
            name,
            provider: "deepseek",
            model: "deepseek-chat",
            contextLength: 128000,
            apiKey: "deepseek-test-key",
          };
        },
        setPersistedModelSelection: vi.fn(),
        getGlobalPreferences: () => ({
          version: 1,
          modelConfigName: "deepseek:deepseek-chat",
          modelProvider: "deepseek",
          modelSelectionKey: "deepseek-chat",
          modelId: "deepseek-chat",
          thinkingLevel: "default",
        }),
        resetForNewSession,
        primaryAgent: {
          modelConfig: {
            name: "my-lmstudio",
            provider: "lmstudio",
            model: "qwen/qwen3.5-9b",
            contextLength: 260000,
            apiKey: "local",
          },
        },
      };

      const ctx = {
        ...makeContext(registry, session, swarmflowHome),
        store: {
          clearSession: vi.fn(),
        },
      };

      await cmd!.handler(ctx, "deepseek:deepseek-chat");

      const persistedSettings = JSON.parse(readFileSync(join(swarmflowHome, "settings.json"), "utf-8"));
      expect(persistedSettings).toEqual({
        providers: {
          anthropic: {},
          deepseek: {
            currentModel: {
              configName: "deepseek:deepseek-chat",
              model: "deepseek-chat",
              thinkingDepth: "default",
            },
            models: [{ id: "deepseek-chat", context_length: 128000 }],
          },
          lmstudio: {
            base_url: "http://localhost:1234/v1",
            models: [{ id: "qwen/qwen3.5-9b", context_length: 260000 }],
          },
        },
        context_budget_percent: 75,
        currentProvider: "deepseek",
      });

      // 模型选择只落 settings.json；旧的 state/model-selection.json 不再生成。
      expect(existsSync(join(swarmflowHome, "state", "model-selection.json"))).toBe(false);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("switches a user supplied model id without packaged preset overrides", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();
    const keyHome = mkdtempSync(join(tmpdir(), "swarmflow-model-keys-"));
    seedEnv(keyHome, { ANTHROPIC_API_KEY: "sk-anthropic" });

    const updateSettings = vi.fn();
    const switchModel = vi.fn();
    const resetForNewSession = vi.fn();
    const session = {
      config: {
        modelNames: [],
        listModelEntries: () => [],
        settings: { providers: {} },
        updateSettings,
      },
      switchModel: (name: string) => {
        switchModel(name);
        (session.primaryAgent as any).modelConfig = {
          name,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          contextLength: 1_000_000,
          apiKey: "sk-inline",
        };
      },
      resetForNewSession,
      primaryAgent: {
        modelConfig: {
          name: "my-openai",
          provider: "openai",
          model: "gpt-5.2",
          contextLength: 400000,
          apiKey: "sk-openai",
        },
      },
    };

      const ctx = makeContext(registry, session);
    await cmd!.handler(ctx, "anthropic:claude-sonnet-4-6-1m");

    expect(updateSettings).toHaveBeenCalledWith({
      providers: {
        anthropic: {
          models: [{ id: "claude-sonnet-4-6-1m", context_length: 128_000, web_search: false }],
        },
      },
    });
    expect(switchModel).toHaveBeenCalledWith("anthropic:claude-sonnet-4-6-1m");
    expect(resetForNewSession).not.toHaveBeenCalled();
    rmSync(keyHome, { recursive: true, force: true });
  });

  it("reuses provider key from existing model when switching to another model in same provider", async () => {
    const registry = buildDefaultRegistry();
    const cmd = registry.lookup("/model");
    expect(cmd).toBeTruthy();
    const keyHome = mkdtempSync(join(tmpdir(), "swarmflow-model-keys-"));
    seedEnv(keyHome, { OPENAI_API_KEY: "sk-openai" });

    const updateSettings = vi.fn();
    const switchModel = vi.fn();
    const resetForNewSession = vi.fn();
    const session = {
      config: {
        modelNames: ["my-openai"],
        listModelEntries: () => ([
          {
            name: "my-openai",
            provider: "openai",
            model: "gpt-5.2",
            apiKeySource: "dotenv",
            apiKeyName: "OPENAI_API_KEY",
            hasResolvedApiKey: true,
          },
        ]),
        settings: { providers: {} },
        updateSettings,
      },
      switchModel: (name: string) => {
        switchModel(name);
        (session.primaryAgent as any).modelConfig = {
          name,
          provider: "openai",
          model: "gpt-5.2-codex",
          contextLength: 400000,
          apiKey: "sk-openai",
        };
      },
      resetForNewSession,
      primaryAgent: {
        modelConfig: {
          name: "my-openai",
          provider: "openai",
          model: "gpt-5.2",
          contextLength: 400000,
          apiKey: "sk-openai",
        },
      },
    };

    const ctx = makeContext(registry, session);
    await cmd!.handler(ctx, "openai:gpt-5.2-codex");

    expect(updateSettings).toHaveBeenCalledWith({
      providers: {
        openai: {
          models: [{ id: "gpt-5.2-codex", context_length: 128_000, web_search: false }],
        },
      },
    });
    expect(switchModel).toHaveBeenCalledWith("openai:gpt-5.2-codex");
    expect(resetForNewSession).not.toHaveBeenCalled();
    rmSync(keyHome, { recursive: true, force: true });
  });

});

describe("/provider command", () => {
  it("uses the Chinese language table for the third-party provider flow by default", () => {
    const registry = buildDefaultRegistry();
    const provider = registry.lookup("/provider");
    expect(provider?.options).toBeTruthy();

    const options = provider!.options!({
      session: { config: new Config({}) },
      swarmflowHomeDir: "F:/tmp/swarmflow-provider-language-home",
    });
    const custom = options.find((option) => option.value === "__protocol__");

    expect(custom?.label).toBe("按协议添加第三方供应商");
    expect(custom?.children?.map((option) => option.label)).toEqual([
      "Anthropic Messages 接口",
      "OpenAI Chat Completions 接口",
      "OpenAI Responses API 接口",
      "Gemini generateContent 接口",
    ]);
  });
});

describe("/rename command", () => {
  it("allows naming an empty session before the first conversation turn", async () => {
    const registry = buildDefaultRegistry();
    const rename = registry.lookup("/rename");
    const session = {
      turnCount: 0,
      setTitle: vi.fn(),
      getDisplayName: () => "New session",
    };
    const appendSwitchCommandEcho = vi.fn();

    await rename!.handler({
      ...makeContext(registry, session),
      appendSwitchCommandEcho,
    }, "Before chat");

    expect(session.setTitle).toHaveBeenCalledWith("Before chat");
    expect(appendSwitchCommandEcho).toHaveBeenCalledWith("/rename", "Before chat");
  });
});
