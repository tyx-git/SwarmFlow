/**
 * Config——把 settings.json 投影为运行时 ModelConfig 与 MCP 服务器配置。
 *
 * 只有两层：settings 的文件形状（settings/types.ts）与投影结果（ModelConfig）。
 * 不再维护 raw 注册表；getModel 时按需解析凭据并缓存。
 */

import { normalizeEndpointUrl } from "../commands/provider/endpoint.js";
import { readOAuthAccessToken, hasOAuthTokens } from "../auth/openai/token-store.js";
import { getProviderDefaultBaseUrl } from "../providers/defaults.js";
import { findProviderPreset } from "../providers/presets.js";
import { providerApiKeyName, FACTORY_PROVIDER_SPECS } from "../providers/provider-specs.js";
import { getDotenvKey, resolveDotenvRef } from "../lifecycle/dotenv.js";
import type { CustomModelEntry, ProviderEntry, SwarmflowSettings } from "./settings/types.js";
import {
  resolveSealedSchema,
  resolveThinkingEncryption,
  resolveTransportProtocol,
} from "../thinking/artifact.js";
import type { ModelApiKeySource, ModelConfig, ModelConfigEntry, MCPServerConfig } from "./types.js";
import {
  getContextLength,
  getMultimodalSupport,
  getWebSearchSupport,
  runtimeTransportProtocol,
} from "./model-capabilities.js";

/** 固定采样温度：编码/工具调用场景取 0，不作为用户设置暴露。 */
const DEFAULT_TEMPERATURE = 0;
const DEFAULT_MAX_TOKENS = 32_000;
const DEFAULT_CONTEXT_LENGTH = 128_000;

/** 凭据解析结果：不解析密钥值，只描述来源与是否可用。 */
interface CredentialDescription {
  source: ModelApiKeySource;
  apiKeyName?: string;
  resolved: boolean;
}

/** settings 中声明的一个模型，与它所属的 provider 条目。 */
interface DeclaredModel {
  providerId: string;
  entry: ProviderEntry;
  model: CustomModelEntry;
}

// ------------------------------------------------------------------
// Config 类——核心配置管理
// ------------------------------------------------------------------

export class Config {
  private _settings: SwarmflowSettings;
  private _models = new Map<string, ModelConfig>();
  private _declared = new Map<string, DeclaredModel>();
  private _mcpServers: MCPServerConfig[];
  private _subAgentInheritMcp: boolean;
  private _subAgentInheritHooks: boolean;

  constructor(settings: SwarmflowSettings = {}) {
    this._settings = structuredClone(settings);
    this._mcpServers = settingsToMcpServers(this._settings);
    this._subAgentInheritMcp = this._settings.sub_agent_inherit_mcp !== false;
    this._subAgentInheritHooks = this._settings.sub_agent_inherit_hooks !== false;
    this._rebuildDeclared();
  }

  /** 当前设置快照。调用方只读；修改请走 updateSettings。 */
  get settings(): SwarmflowSettings {
    return this._settings;
  }

  get subAgentInheritMcp(): boolean {
    return this._subAgentInheritMcp;
  }

  get subAgentInheritHooks(): boolean {
    return this._subAgentInheritHooks;
  }

  /** 获取所有 MCP 服务器配置 */
  get mcpServerConfigs(): MCPServerConfig[] {
    return this._mcpServers;
  }

  /** 是否至少有一个可用的提供商入口（用于服务端 needs_init 判断）。 */
  get hasConfiguredProvider(): boolean {
    if (Object.keys(this._settings.providers ?? {}).length > 0) return true;
    return this._hasAnyProviderApiKey();
  }

  private _hasAnyProviderApiKey(): boolean {
    for (const spec of FACTORY_PROVIDER_SPECS) {
      if (spec.credential.kind !== "api_key") continue;
      if (getDotenvKey(providerApiKeyName(spec.id))?.trim()) return true;
    }
    for (const providerId of Object.keys(this._settings.providers ?? {})) {
      if (getDotenvKey(providerApiKeyName(providerId))?.trim()) return true;
    }
    return false;
  }

  /**
   * 合并设置并重建声明索引。
   *
   * 浅合并：`providers`/`mcp_servers` 会整体替换，调用方需传完整 map。
   */
  updateSettings(patch: Partial<SwarmflowSettings>): void {
    this._settings = { ...this._settings, ...structuredClone(patch) };
    if (patch.sub_agent_inherit_mcp !== undefined) {
      this._subAgentInheritMcp = patch.sub_agent_inherit_mcp !== false;
    }
    if (patch.sub_agent_inherit_hooks !== undefined) {
      this._subAgentInheritHooks = patch.sub_agent_inherit_hooks !== false;
    }
    this._mcpServers = settingsToMcpServers(this._settings);
    this._rebuildDeclared();
    this._models.clear();
  }

  /** 从 settings.providers 重建 "provider:model" → DeclaredModel 索引。 */
  private _rebuildDeclared(): void {
    this._declared.clear();
    for (const [providerId, entry] of Object.entries(this._settings.providers ?? {})) {
      if (!entry || typeof entry !== "object") continue;
      if (!Array.isArray(entry.models)) continue;
      for (const model of entry.models) {
        if (!model || typeof model.id !== "string" || model.id.trim() === "") continue;
        if (
          typeof model.context_length !== "number"
          || !Number.isFinite(model.context_length)
          || model.context_length <= 0
        ) {
          continue;
        }
        this._declared.set(`${providerId}:${model.id}`, { providerId, entry, model });
      }
    }
  }

  /**
   * 描述声明的模型使用哪条凭据路径：OAuth、本地端点，或 `.env` 中的
   * `<PROVIDER>_API_KEY`。
   */
  private _describeCredential(declared: DeclaredModel): CredentialDescription {
    const { providerId, entry } = declared;
    if (providerId === "openai-codex") {
      return { source: "oauth", resolved: hasOAuthTokens() };
    }
    const preset = findProviderPreset(providerId);
    if (preset?.localServer) return { source: "local", resolved: true };

    const apiKeyName = providerApiKeyName(providerId);
    if (getDotenvKey(apiKeyName)?.trim()) {
      return { source: "dotenv", apiKeyName, resolved: true };
    }
    if (entry.custom === true || entry.base_url) {
      return { source: "local", resolved: true };
    }
    return { source: "dotenv", apiKeyName, resolved: false };
  }

  /** 缺少密钥时的统一错误文案。 */
  private _missingKeyError(name: string, provider: string, modelName: string): Error {
    const apiKeyName = providerApiKeyName(provider);
    return new Error(
      `Missing API key for model config '${name}' (${provider}/${modelName}).\n` +
      `Set ${apiKeyName} in ~/.swarmflow/.env (run 'swarmflow init').`,
    );
  }

  /** 把声明条目投影为完整的 ModelConfig，解析 API 密钥、能力标志等 */
  private _buildModel(name: string, declared: DeclaredModel): ModelConfig {
    const { providerId: provider, entry, model } = declared;
    const modelName = model.id;
    const credential = this._describeCredential(declared);

    let resolvedApiKey: string;
    if (credential.source === "oauth") {
      const token = readOAuthAccessToken();
      if (!token) {
        throw new Error(
          `Missing OAuth token for model config '${name}' (${provider}/${modelName}): ` +
          "no OpenAI OAuth credentials stored.\n" +
          "Run 'swarmflow oauth' to log in with your ChatGPT account.",
        );
      }
      resolvedApiKey = token;
    } else if (credential.source === "local") {
      resolvedApiKey = "local";
    } else {
      const key = credential.apiKeyName ? getDotenvKey(credential.apiKeyName) : undefined;
      if (!key || key.trim() === "") {
        throw this._missingKeyError(name, provider, modelName);
      }
      resolvedApiKey = key;
    }

    const transportProtocol = entry.protocol
      ? runtimeTransportProtocol(entry.protocol) ?? resolveTransportProtocol(provider)
      : resolveTransportProtocol(provider);

    // 端点只在这里归一化：provider 拿到的永远是所选协议需要的 base URL。
    const baseUrl = entry.base_url
      ? normalizeEndpointUrl(entry.base_url, transportProtocol).baseUrl
      : getProviderDefaultBaseUrl(provider);
    if (!baseUrl) {
      throw new Error(
        `No base URL for model config '${name}' (${provider}); ` +
        `set providers.${provider}.base_url in settings.json.`,
      );
    }

    return {
      name,
      provider,
      model: modelName,
      apiKey: resolvedApiKey,
      apiKeySource: credential.source,
      apiKeyName: credential.apiKeyName,
      baseUrl,
      custom: entry.custom === true,
      label: entry.label,
      temperature: DEFAULT_TEMPERATURE,
      maxTokens: model.max_output_tokens ?? DEFAULT_MAX_TOKENS,
      contextLength: getContextLength(modelName, model.context_length),
      supportsMultimodal: getMultimodalSupport(modelName, model.multimodal),
      thinkingBudget: model.thinking_budget ?? 0,
      supportsWebSearch: getWebSearchSupport(modelName, model.web_search, provider),
      transportProtocol,
      thinkingEncryption: resolveThinkingEncryption(provider),
      sealedSchema: resolveSealedSchema(provider),
      extra: entry.extra ?? {},
    };
  }

  /** 获取指定名称的模型配置，带缓存；未找到或凭据缺失时抛出错误 */
  getModel(name: string): ModelConfig {
    const cached = this._models.get(name);
    if (cached) return cached;

    const declared = this._declared.get(name);
    if (!declared) {
      const available = [...this._declared.keys()].join(", ") || "(none)";
      throw new Error(`Model config '${name}' not found. Available: ${available}`);
    }

    const model = this._buildModel(name, declared);
    this._models.set(name, model);
    return model;
  }

  /** 使指定模型的缓存失效，下次 getModel 时会重新构建 */
  invalidateModel(name: string): void {
    this._models.delete(name);
  }

  /** 使指定提供商的所有模型缓存失效 */
  invalidateModelsByProvider(provider: string): void {
    for (const [name, declared] of this._declared) {
      if (declared.providerId === provider) {
        this._models.delete(name);
      }
    }
  }

  /** 返回所有已声明的模型配置名称列表 */
  get modelNames(): string[] {
    return [...this._declared.keys()];
  }

  /**
   * 返回不解析凭据的模型条目。
   * 用于 UI 需要显示缺失的 API 密钥而不是抛出错误的场景。
   */
  listModelEntries(): ModelConfigEntry[] {
    const out: ModelConfigEntry[] = [];
    for (const [name, declared] of this._declared) {
      const credential = this._describeCredential(declared);
      out.push({
        name,
        provider: declared.providerId,
        model: declared.model.id,
        label: declared.entry.label,
        apiKeySource: credential.source,
        apiKeyName: credential.apiKeyName,
        hasResolvedApiKey: credential.resolved,
      });
    }
    return out;
  }

  /** 查找第一个精确匹配提供商 + 模型 ID 的模型配置名称 */
  findModelConfigName(provider: string, model: string): string | undefined {
    for (const [name, declared] of this._declared) {
      if (declared.providerId === provider && declared.model.id === model) {
        return name;
      }
    }
    return undefined;
  }

  /**
   * 返回最佳默认模型名称。
   * 优先级：第一个具有可解析 API 密钥的 > 第一个模型。
   */
  get defaultModel(): string | undefined {
    const names = [...this._declared.keys()];
    for (const name of names) {
      if (this._describeCredential(this._declared.get(name)!).resolved) {
        return name;
      }
    }
    return names.length > 0 ? names[0] : undefined;
  }
}

// ------------------------------------------------------------------
// MCP 投影
// ------------------------------------------------------------------

/** 把 settings.mcp_servers 投影为 MCPClientManager 期望的数组。 */
export function settingsToMcpServers(settings: SwarmflowSettings): MCPServerConfig[] {
  const mcpServers: MCPServerConfig[] = [];
  if (!settings.mcp_servers) return mcpServers;

  for (const [name, cfg] of Object.entries(settings.mcp_servers)) {
    if (!cfg || typeof cfg !== "object") continue;
    if (cfg.disabled) continue;
    const env: Record<string, string> = {};
    if (cfg.env) {
      for (const [k, v] of Object.entries(cfg.env)) {
        // 解析 ${VAR} 引用：只从 ~/.swarmflow/.env 注册表读取
        if (typeof v === "string" && v.startsWith("${") && v.endsWith("}")) {
          const resolved = resolveDotenvRef(v);
          if (resolved !== undefined) env[k] = resolved;
        } else {
          env[k] = v;
        }
      }
    }
    mcpServers.push({
      name,
      transport: cfg.transport ?? "stdio",
      command: cfg.command ?? "",
      args: cfg.args ?? [],
      url: cfg.url ?? "",
      env,
      envAllowlist: cfg.env_allowlist,
      sensitiveTools: cfg.sensitive_tools,
    });
  }

  return mcpServers;
}
