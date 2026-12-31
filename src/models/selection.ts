/**
 * 模型选择解析和验证逻辑。
 *
 * 处理从配置名称或 provider:model 目标解析模型选择，
 * 以及思考级别的验证。
 */

import { hasOAuthTokens } from "../auth/index.js";
import { findProviderPreset, providerApiKeyName } from "../providers/index.js";
import { isCredentialConfigured, resolveCredentialSlot, type Config, type ModelApiKeySource, type ProviderEntry } from "../config/index.js";
import type { ModelResolutionSession } from "../session/index.js";
import { describeModel } from "./presentation.js";
import { DEFAULT_CONTEXT_LENGTH } from "../env.js";
import { SystemError } from "../lib/index.js";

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
export function readModelEntries(config: Config): ModelEntryLike[] {
  return config.listModelEntries();
}

/**
 * 检查 `~/.swarmflow/.env` 或 OAuth 是否提供该 provider 的凭据。
 * 本地 provider 与带 base_url 的自定义端点不需要密钥。
 */
export function hasProviderApiKey(
  providerId: string,
  entry?: Pick<ProviderEntry, "custom" | "base_url">,
): boolean {
  const slot = resolveCredentialSlot(providerId);
  if (slot) {
    return isCredentialConfigured(slot) || entry?.custom === true || Boolean(entry?.base_url);
  }

  const preset = findProviderPreset(providerId);
  if (preset?.credentialKind === "local") return true;
  return preset?.credentialKind === "oauth" ? hasOAuthTokens() : false;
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

  const knownNames = new Set<string>(config.modelNames);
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
    throw new SystemError(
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
    const providerEntry = config.settings.providers?.[parsed.provider];

    if (!hasProviderApiKey(parsed.provider, providerEntry)) {
      if (parsed.provider === "openai-codex") {
        throw new SystemError(
          "Not logged in to OpenAI (ChatGPT).\n" +
          "Run 'swarmflow oauth' to log in with your ChatGPT account.",
        );
      }
      const preset = findProviderPreset(parsed.provider);
      const apiKeyName = providerApiKeyName(parsed.provider);
      throw new SystemError(
        `Missing API key for provider '${parsed.provider}'${preset ? ` (${preset.name})` : ""}.` +
        `\nSet ${apiKeyName} in ~/.swarmflow/.env (run 'swarmflow init').` +
        `\nTip: select ${parsed.provider}:${parsed.model} in /model to import or paste a key.`,
      );
    }

    // 无现成条目：把该模型写入 settings 的 provider 条目，交给统一投影解析。
    const settingsProviders = { ...(config.settings.providers ?? {}) };
    const entry = { ...(settingsProviders[parsed.provider] ?? {}) };
    const models = [...(entry.models ?? [])];
    if (!models.some((item) => item.id === resolvedModel)) {
      models.push({ id: resolvedModel, context_length: DEFAULT_CONTEXT_LENGTH, web_search: false });
    }
    entry.models = models;
    settingsProviders[parsed.provider] = entry;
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
      : new SystemError(String(configResolutionError));
  }

  throw new SystemError("Saved session is missing persisted model identity.");
}
