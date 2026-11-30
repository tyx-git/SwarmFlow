/**
 * InitService — 初始化向导的纯逻辑层。
 *
 * 提供初始化向导所需的所有数据查询和配置操作，
 * 没有任何 UI 依赖。TUI 向导（inquirer）和
 * 服务器模式 init RPC（用于 GUI）都驱动这个相同的服务。
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { getSwarmflowHomeDir } from "../config/home-dir.js";
import {
  PROVIDER_PRESETS,
  type ProviderPreset,
} from "../providers/presets.js";
import { fetchModelsFromServer } from "../models/discovery.js";
import { normalizeEndpointUrl } from "../commands/provider/endpoint.js";
import { PROVIDER_DISCOVERY_TIMEOUT_MS, SMALL_CONTEXT_LENGTH } from "../env.js";
import { setDotenvKey, getDotenvKey } from "../lifecycle/dotenv.js";
import { providerApiKeyName } from "../providers/provider-specs.js";
import { PROMPTS_DIR_NAME, SKILLS_DIR_NAME, SWARMFLOW_DIR_NAME, TEMPLATES_DIR_NAME } from "../env.js";
import type { SwarmflowSettings, ProviderEntry } from "../config/settings/types.js";
import { saveSettings, globalSettingsPath, loadGlobalSettings } from "../config/settings/io.js";
import { hasOAuthTokens } from "../auth/openai/token-store.js";
import { Config } from "../config/loader.js";
import type { ModelPickerSessionView } from "../session/contract.js";
import { getThinkingLevels, getSubAgentThinkingLevels } from "../config/model-capabilities.js";
import { buildModelPickerTree } from "../models/picker/model-tree.js";
import { labelModelPickerNode } from "../models/picker/labels.js";
import type { ModelPickerTreeNode } from "../models/picker/types.js";
import { parseProviderModelTarget } from "../models/selection.js";
import { describeModel } from "../models/presentation.js";

import type {
  ConfigStatus,
  ModelPickerNode,
  ModelSelection,
  ProviderPresetInfo,
  SearchApiOption,
} from "./types.js";

export const SEARCH_API_OPTIONS: readonly SearchApiOption[] = [
  { keyName: "SERPER_API_KEY", name: "Serper", url: "https://serper.dev", free: "2,500 queries/month", configured: false },
  { keyName: "TAVILY_API_KEY", name: "Tavily", url: "https://tavily.com", free: "1,000 queries/month", configured: false },
  { keyName: "EXA_API_KEY", name: "Exa", url: "https://exa.ai", free: "one-time credit", configured: false },
  { keyName: "BRAVE_API_KEY", name: "Brave Search", url: "https://brave.com/search/api/", free: "$5 credit", configured: false },
];

// ------------------------------------------------------------------
// InitService
// ------------------------------------------------------------------

export class InitService {
  private configuredProviders = new Map<string, ProviderEntry>();
  private readonly homeDir: string;

  constructor() {
    this.homeDir = getSwarmflowHomeDir();
    this.configuredProviders = this.detectConfiguredProviders();
  }

  // ── 配置检测 ──

  checkConfigStatus(): ConfigStatus {
    const existingSettings = loadGlobalSettings(this.homeDir);
    const hasProviders =
      Boolean(existingSettings.providers && Object.keys(existingSettings.providers).length > 0) ||
      this.hasAnyProviderApiKey(existingSettings);

    return {
      configured: hasProviders,
      hasProviders,
      providers: this.listProviderPresets(),
    };
  }

  // ── 提供商预设 ──

  listProviderPresets(): ProviderPresetInfo[] {
    return PROVIDER_PRESETS.map((preset) => ({
      id: preset.id,
      name: preset.name,
      apiKeyName: preset.apiKeyName,
      configured: this.isProviderConfigured(preset),
      isOAuth: preset.id === "openai-codex",
      isLocal: Boolean(preset.localServer),
      models: (this.configuredProviders.get(preset.id)?.models ?? []).map((model) => ({
        key: model.id,
        id: model.id,
        label: model.id,
      })),
    }));
  }

  // ── 提供商配置 ──

  configureApiKeyProvider(providerId: string, apiKey: string): { ok: boolean; apiKeyName: string } {
    const preset = PROVIDER_PRESETS.find((p) => p.id === providerId);
    if (!preset) throw new Error(`Unknown provider: ${providerId}`);
    if (preset.localServer) throw new Error(`${providerId} is a local server, use configureLocalProvider`);

    const apiKeyName = preset.apiKeyName;
    if (!apiKeyName) throw new Error(`${providerId} does not use an API key`);
    if (apiKey.trim()) {
      setDotenvKey(apiKeyName, apiKey.trim());
    }
    this.configuredProviders.set(providerId, {
      ...this.configuredProviders.get(providerId),
    });
    return { ok: true, apiKeyName };
  }

  async configureLocalProvider(
    _providerId: string,
    baseUrl: string,
    apiKey?: string,
  ): Promise<{
    ok: boolean;
    models: Array<{ id: string; contextLength?: number }>;
  }> {
    const effectiveKey = apiKey?.trim() || "local";
    const models = await fetchModelsFromServer(
      normalizeEndpointUrl(baseUrl, "openai-chat").baseUrl,
      PROVIDER_DISCOVERY_TIMEOUT_MS,
      effectiveKey,
    );
    return { ok: true, models };
  }

  saveLocalProvider(
    providerId: string,
    baseUrl: string,
    modelId: string,
    contextLength?: number,
    apiKey?: string,
  ): void {
    if (apiKey && apiKey !== "local") {
      setDotenvKey(providerApiKeyName(providerId), apiKey);
    }
    const entry: ProviderEntry = {
      base_url: normalizeEndpointUrl(baseUrl, "openai-chat").baseUrl,
      models: [{ id: modelId, context_length: contextLength ?? SMALL_CONTEXT_LENGTH }],
    };
    this.configuredProviders.set(providerId, entry);
  }

  // ── 模型选择树 ──

  buildModelPickerTree(currentSelection?: ModelSelection): ModelPickerNode[] {
    const session = this.createPickerSession(currentSelection);
    const tree = buildModelPickerTree({
      session,
      includeAddProviderAction: false,
      includeLocalDiscoverActions: true,
    });
    return this.serializeTree(tree);
  }

  resolveModelSelection(target: string): ModelSelection {
    const parsed = parseProviderModelTarget(target);
    if (!parsed) throw new Error(`Invalid model target: ${target}`);

    return {
      configName: `${parsed.provider}:${parsed.model}`,
      providerId: parsed.provider,
      selectionKey: parsed.model,
      modelId: parsed.model,
    };
  }

  describeModelSelection(selection: ModelSelection): string {
    const description = describeModel({
      providerId: selection.providerId,
      selectionKey: selection.selectionKey,
      modelId: selection.modelId,
      configName: selection.configName,
    });
    return description.scopedDetailedLabel || selection.configName;
  }

  // ── 思考深度 ──

  getThinkingLevels(modelId: string): string[] {
    return getThinkingLevels(modelId);
  }

  getSubAgentThinkingLevels(modelId: string): string[] {
    return getSubAgentThinkingLevels(modelId);
  }

  // ── 网络搜索 ──

  getSearchApiOptions(): SearchApiOption[] {
    return SEARCH_API_OPTIONS.map((opt) => ({
      ...opt,
      configured: Boolean(getDotenvKey(opt.keyName)?.trim()),
    }));
  }

  saveSearchApiKey(keyName: string, apiKey: string): void {
    if (!SEARCH_API_OPTIONS.some((opt) => opt.keyName === keyName)) {
      throw new Error(`Unknown search API key name: ${keyName}`);
    }
    if (apiKey.trim()) {
      setDotenvKey(keyName, apiKey.trim());
    }
  }

  // ── 保存最终配置 ──

  saveConfiguration(opts: {
    modelSelection?: ModelSelection;
    thinkingLevel?: string;
  }): void {
    const providers: Record<string, ProviderEntry> = {};
    this.configuredProviders.forEach((entry, id) => {
      providers[id] = entry;
    });

    // 模型与思考深度只写入 settings.json：currentProvider + currentModel。
    // state/model-selection.json 已废弃，不再生成。
    const selection = opts.modelSelection;
    const selectedProvider = selection?.providerId?.trim();
    const selectedModel = selection?.modelId?.trim() || selection?.selectionKey?.trim();
    let currentProvider: string | undefined;
    if (selection && selectedProvider && selectedModel && providers[selectedProvider]) {
      providers[selectedProvider] = {
        ...providers[selectedProvider],
        currentModel: {
          model: selectedModel,
          ...(selection.configName ? { configName: selection.configName } : {}),
          ...(opts.thinkingLevel ? { thinkingDepth: opts.thinkingLevel } : {}),
        },
      };
      currentProvider = selectedProvider;
    }

    for (const [id, entry] of Object.entries(providers)) {
      if (id !== currentProvider && Object.keys(entry).length === 0) {
        delete providers[id];
      }
    }

    const settings: SwarmflowSettings = {
      currentProvider,
      thinking_level:
        opts.thinkingLevel && opts.thinkingLevel !== "off"
          ? opts.thinkingLevel
          : undefined,
      providers: Object.keys(providers).length > 0 ? providers : undefined,
    };

    saveSettings(settings, globalSettingsPath(this.homeDir));

    mkdirSync(join(this.homeDir, PROMPTS_DIR_NAME, TEMPLATES_DIR_NAME), { recursive: true });
    mkdirSync(join(this.homeDir, SKILLS_DIR_NAME), { recursive: true });

    // 为会话产物创建 workspace 的 .swarmflow 目录占位。
    mkdirSync(join(process.cwd(), SWARMFLOW_DIR_NAME), { recursive: true });
  }

  // ── 内部辅助函数 ──

  private detectConfiguredProviders(): Map<string, ProviderEntry> {
    const providers = new Map<string, ProviderEntry>();
    const existingProviders = loadGlobalSettings(this.homeDir).providers ?? {};
    for (const preset of PROVIDER_PRESETS) {
      const existing = existingProviders[preset.id];
      if (existing) providers.set(preset.id, existing);
      if (preset.credentialKind === "api_key") {
        if (preset.apiKeyName && getDotenvKey(preset.apiKeyName)?.trim()) {
          providers.set(preset.id, { ...existing });
        }
        continue;
      }
      if (preset.credentialKind === "oauth" && hasOAuthTokens()) {
        providers.set(preset.id, { ...existing });
      }
    }
    return providers;
  }

  private hasAnyProviderApiKey(settings: SwarmflowSettings): boolean {
    for (const preset of PROVIDER_PRESETS) {
      if (preset.credentialKind === "api_key" && preset.apiKeyName && getDotenvKey(preset.apiKeyName)?.trim()) {
        return true;
      }
    }
    for (const providerId of Object.keys(settings.providers ?? {})) {
      if (getDotenvKey(providerApiKeyName(providerId))?.trim()) return true;
    }
    return false;
  }

  private isProviderConfigured(preset: ProviderPreset): boolean {
    if (this.configuredProviders.has(preset.id)) return true;
    if (preset.localServer) return false;
    if (preset.credentialKind === "oauth") return hasOAuthTokens();
    return Boolean(getDotenvKey(preset.apiKeyName ?? providerApiKeyName(preset.id))?.trim());
  }

  private createPickerSession(currentSelection?: ModelSelection): ModelPickerSessionView {
    const config = new Config({ providers: Object.fromEntries(this.configuredProviders) });

    let currentModelConfig: { provider?: string; model?: string } | undefined;
    if (currentSelection) {
      try {
        currentModelConfig = config.getModel(currentSelection.configName);
      } catch {
        currentModelConfig = { provider: currentSelection.providerId, model: currentSelection.modelId };
      }
    }

    return {
      config,
      currentModelConfigName: currentSelection?.configName,
      primaryAgent: { modelConfig: currentModelConfig ?? { provider: "", model: "" } },
    };
  }

  private serializeTree(nodes: ModelPickerTreeNode[]): ModelPickerNode[] {
    return nodes.map((node) => ({
      id: node.id,
      label: labelModelPickerNode(node),
      value: node.value,
      children: node.children ? this.serializeTree(node.children) : undefined,
    }));
  }
}
