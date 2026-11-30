/**
 * 模型选择解析和验证逻辑。
 *
 * 处理从配置名称或 provider:model 目标解析模型选择，
 * 以及思考级别的验证。
 */

import { hasOAuthTokens } from "../auth/openai/token-store.js";
import { findProviderPreset } from "../providers/presets.js";
import { providerApiKeyName } from "../providers/provider-specs.js";
import { getDotenvKey } from "../lifecycle/dotenv.js";
import type { ModelApiKeySource } from "../config/types.js";
import type { ModelResolutionSession } from "../session/contract.js";
import { describeModel } from "../models/presentation.js";
import { DEFAULT_CONTEXT_LENGTH } from "../env.js";

/** 模型条目接口 */
export type ModelEntryLike = {
  name: string;
  provider: string;
  model: string;
  apiKeySource: ModelApiKeySource;
  apiKeyName?: string;
  hasResolvedApiKey: boolean;
};

/** 持久化的模型选择 */
export interface PersistedModelSelection {
  modelConfigName?: string;
  modelProvider?: string;
  modelSelectionKey?: string;
  modelId?: string;
}

/** 解析后的模型选择 */
export interface ResolvedModelSelection {
  selectedConfigName: string;
  selectedHint: string;
  modelProvider: string;
  modelSelectionKey: string;
  modelId: string;
  /** 该选择是否由 settings 中已声明的模型解析而来（false 表示临时创建）。 */
  runtimeCreated?: boolean;
}

/**
 * 从配置中读取模型条目列表。
 */
export function readModelEntries(config: any): ModelEntryLike[] {
  if (typeof config?.listModelEntries === "function") {
    try {
      const entries = config.listModelEntries();
      if (Array.isArray(entries)) return entries as ModelEntryLike[];
    } catch {
      // 回退到兼容模式
    }
  }

  const out: ModelEntryLike[] = [];
  for (const name of (config?.modelNames as string[]) ?? []) {
    try {
      const mc = config.getModel(name);
      out.push({
        name,
        provider: String(mc.provider ?? ""),
        model: String(mc.model ?? ""),
        apiKeySource: (mc.apiKeySource ?? "dotenv") as ModelApiKeySource,
        apiKeyName: mc.apiKeyName,
        hasResolvedApiKey: Boolean(mc.apiKey),
      });
    } catch {
      // 忽略无效条目
    }
  }
  return out;
}

/**
 * 检查 `~/.swarmflow/.env` 或 OAuth 是否提供该 provider 的凭据。
 * 本地 provider 不需要密钥。
 */
export function hasProviderApiKey(providerId: string): boolean {
  const preset = findProviderPreset(providerId);
  if (preset?.credentialKind === "local") return true;
  if (preset?.credentialKind === "oauth") {
    try {
      return hasOAuthTokens();
    } catch {
      return false;
    }
  }
  return Boolean(getDotenvKey(providerApiKeyName(providerId))?.trim());
}

/**
 * 解析 provider:model 格式的目标字符串。
 */
export function parseProviderModelTarget(target: string): { provider: string; model: string } | null {
  const idx = target.indexOf(":");
  if (idx <= 0 || idx >= target.length - 1) return null;
  return {
    provider: target.slice(0, idx),
    model: target.slice(idx + 1),
  };
}

/**
 * 解析模型选择。
 * 支持配置名称或 provider:model 格式。
 */
export function resolveModelSelection(
  session: ModelResolutionSession,
  target: string,
): ResolvedModelSelection {
  const config = session.config;
  let selectedConfigName = target;

  const knownNames = new Set<string>((config?.modelNames as string[]) ?? []);
  if (knownNames.has(selectedConfigName)) {
    const existing = config.getModel(selectedConfigName);
    const descriptor = describeModel({
      configName: selectedConfigName,
      providerId: existing.provider,
      selectionKey: existing.model,
      modelId: existing.model,
    });
    return {
      selectedConfigName,
      selectedHint: descriptor.scopedDetailedLabel,
      modelProvider: existing.provider,
      modelSelectionKey: existing.model,
      modelId: existing.model,
    };
  }

  const parsed = parseProviderModelTarget(target);
  if (!parsed) {
    throw new Error(
      "Invalid model target. Use config name or provider:model (e.g. openai:gpt-5.4).",
    );
  }

  const resolvedModel = parsed.model;
  const selectionKey = parsed.model;

  const entries = readModelEntries(config);
  const exactEntries = entries.filter((entry) =>
    entry.provider === parsed.provider && entry.model === resolvedModel,
  );
  const exactWithKey = exactEntries.find((entry) => entry.hasResolvedApiKey);

  if (exactWithKey) {
    selectedConfigName = exactWithKey.name;
  } else {
    const providerEntry = (config as any)?.settings?.providers?.[parsed.provider];
    const hasEndpoint = Boolean(providerEntry?.base_url);

    if (!hasProviderApiKey(parsed.provider) && !hasEndpoint) {
      if (parsed.provider === "openai-codex") {
        throw new Error(
          "Not logged in to OpenAI (ChatGPT).\n" +
          "Run 'swarmflow oauth' to log in with your ChatGPT account.",
        );
      }
      const preset = findProviderPreset(parsed.provider);
      const apiKeyName = providerApiKeyName(parsed.provider);
      throw new Error(
        `Missing API key for provider '${parsed.provider}'${preset ? ` (${preset.name})` : ""}.` +
        `\nSet ${apiKeyName} in ~/.swarmflow/.env (run 'swarmflow init').` +
        `\nTip: select ${parsed.provider}:${parsed.model} in /model to import or paste a key.`,
      );
    }

    // 无现成条目：把该模型写入 settings 的 provider 条目，交给统一投影解析。
    const settingsProviders = { ...((config as any)?.settings?.providers ?? {}) };
    const entry = { ...(settingsProviders[parsed.provider] ?? {}) };
    const models = [...(entry.models ?? [])];
    if (!models.some((item: { id: string }) => item.id === resolvedModel)) {
      models.push({ id: resolvedModel, context_length: DEFAULT_CONTEXT_LENGTH, web_search: false });
    }
    entry.models = models;
    settingsProviders[parsed.provider] = entry;
    if (typeof (config as any)?.updateSettings !== "function") {
      throw new Error("Runtime model creation is not supported by this config object.");
    }
    config.updateSettings({ providers: settingsProviders });
    selectedConfigName = `${parsed.provider}:${resolvedModel}`;
  }

  const descriptor = describeModel({
    configName: selectedConfigName,
    providerId: parsed.provider,
    selectionKey,
    modelId: resolvedModel,
  });
  return {
    selectedConfigName,
    selectedHint: descriptor.scopedDetailedLabel,
    modelProvider: parsed.provider,
    modelSelectionKey: selectionKey,
    modelId: resolvedModel,
    runtimeCreated: true,
  };
}

/**
 * 解析持久化的模型选择。
 */
export function resolvePersistedModelSelection(
  session: ModelResolutionSession,
  selection: PersistedModelSelection,
): ResolvedModelSelection {
  const configName = selection.modelConfigName?.trim();
  let configResolutionError: unknown;

  if (configName) {
    try {
      const existing = session.config.getModel(configName);
      const descriptor = describeModel({
        configName,
        providerId: existing.provider,
        selectionKey: selection.modelSelectionKey?.trim() || existing.model,
        modelId: existing.model,
      });
      return {
        selectedConfigName: configName,
        selectedHint: descriptor.scopedDetailedLabel,
        modelProvider: existing.provider,
        modelSelectionKey: selection.modelSelectionKey?.trim() || existing.model,
        modelId: existing.model,
      };
    } catch (err) {
      configResolutionError = err;
    }
  }

  const provider = selection.modelProvider?.trim();
  const selectionKey = selection.modelSelectionKey?.trim() || selection.modelId?.trim();
  if (provider && selectionKey) {
    return resolveModelSelection(session, `${provider}:${selectionKey}`);
  }

  if (configResolutionError) {
    throw configResolutionError instanceof Error
      ? configResolutionError
      : new Error(String(configResolutionError));
  }

  throw new Error("Saved session is missing persisted model identity.");
}
