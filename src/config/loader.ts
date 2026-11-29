/**
 * Config——把 settings.json 投影为运行时 ModelConfig 与 MCP 服务器配置。
 *
 * 只有两层：settings 的文件形状（settings/types.ts）与投影结果（ModelConfig）。
 * 不再维护 raw 注册表；getModel 时按需解析凭据并缓存。
 */

import { normalizeEndpointUrl } from "../commands/provider/endpoint.js";
import { readOAuthAccessToken, hasOAuthTokens } from "../auth/openai/token-store.js";
import { loadGitHubTokens, hasGitHubTokens } from "../auth/github-copilot-oauth.js";
import { getProviderDefaultBaseUrl } from "../providers/defaults.js";
import { findProviderPreset } from "../providers/presets.js";
import {
  MANAGED_PROVIDER_CREDENTIAL_SPECS,
  hasAnyManagedCredential,
} from "./managed-provider-credentials.js";
import type { CustomModelEntry, ProviderEntry, SwarmflowSettings } from "./settings/types.js";
import {
  resolveSealedSchema,
  resolveThinkingEncryption,
  resolveTransportProtocol,
} from "../thinking/artifact.js";
import type { ModelConfig, ModelConfigEntry, MCPServerConfig } from "./types.js";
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

/** 解析 ${ENV_VAR} 格式的环境变量引用，返回变量名或 null */
function parseEnvRef(value: string): string | null {
  if (typeof value === "string" && value.startsWith("${") && value.endsWith("}")) {
    return value.slice(2, -1);
  }
  return null;
}

/** 检查 API 密钥值是否可以成功解析（OAuth 令牌存在或环境变量已设置） */
function hasResolvableApiKey(value: unknown): boolean {
  if (typeof value !== "string" || value.trim() === "") return false;
  if (value === "oauth:openai-codex") return hasOAuthTokens();
  if (value === "oauth:copilot") return hasGitHubTokens();
  if (value.startsWith("${") && value.endsWith("}")) {
    const envName = value.slice(2, -1);
    const resolved = process.env[envName];
    return typeof resolved === "string" && resolved.trim() !== "";
  }
  return true;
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
    for (const entry of Object.values(this._settings.providers ?? {})) {
      if (entry?.base_url || entry?.api_key_env || entry?.api_key) return true;
    }
    return hasAnyManagedCredential();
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
   * 解析 settings 条目对应的原始 API 密钥值。
   * 本地/自定义端点用 api_key（缺省 "local"）；云端用 api_key_env / api_key /
   * OAuth 哨兵 / preset 环境变量 / 托管内部槽。
   */
  private _resolveApiKeyRaw(declared: DeclaredModel): string {
    const { providerId, entry } = declared;
    if (entry.api_key_env) return `\${${entry.api_key_env}}`;
    if (entry.api_key) return entry.api_key;
    if (entry.base_url) return "local";
    if (providerId === "openai-codex") return "oauth:openai-codex";
    if (providerId === "copilot") return "oauth:copilot";
    const preset = findProviderPreset(providerId);
    if (preset && process.env[preset.envVar]?.trim()) {
      return `\${${preset.envVar}}`;
    }
    const managed = MANAGED_PROVIDER_CREDENTIAL_SPECS.find(
      (spec) => spec.providerId === providerId,
    );
    return managed ? `\${${managed.internalEnvVar}}` : "";
  }

  /** 把声明条目投影为完整的 ModelConfig，解析 API 密钥、能力标志等 */
  private _buildModel(name: string, declared: DeclaredModel): ModelConfig {
    const { providerId: provider, entry, model } = declared;
    const modelName = model.id;
    const apiKeyRaw = this._resolveApiKeyRaw(declared);

    if (!apiKeyRaw) {
      throw new Error(
        `Missing API key for model config '${name}' (${provider}/${modelName}).\n` +
        "Run 'swarmflow init' to configure a provider.",
      );
    }

    const apiKeyEnv = parseEnvRef(apiKeyRaw);
    const resolvedApiKey = (() => {
      if (apiKeyRaw === "oauth:openai-codex") {
        const token = readOAuthAccessToken();
        if (!token) {
          throw new Error(
            `Missing OAuth token for model config '${name}' (${provider}/${modelName}): ` +
            "no OpenAI OAuth credentials stored.\n" +
            "Run 'swarmflow oauth' to log in with your ChatGPT account.",
          );
        }
        return token;
      }
      if (apiKeyRaw === "oauth:copilot") {
        const gh = loadGitHubTokens();
        if (!gh) {
          throw new Error(
            `Missing OAuth token for model config '${name}' (${provider}/${modelName}): ` +
            "no GitHub Copilot credentials stored.\n" +
            "Run 'swarmflow oauth' to log in with your GitHub account.",
          );
        }
        return gh.access_token;
      }
      if (!apiKeyEnv) return apiKeyRaw;
      const fromEnv = process.env[apiKeyEnv];
      if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
        return fromEnv;
      }
      throw new Error(
        `Missing API key for model config '${name}' (${provider}/${modelName}): ` +
        `environment variable '${apiKeyEnv}' is not set.\n` +
        "Run 'swarmflow init' to configure API keys, or export that variable and retry.",
      );
    })();

    const transportProtocol = entry.protocol
      ? runtimeTransportProtocol(entry.protocol) ?? resolveTransportProtocol(provider, modelName)
      : resolveTransportProtocol(provider, modelName);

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
      apiKeyRaw,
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
      thinkingEncryption: resolveThinkingEncryption(provider, modelName),
      sealedSchema: resolveSealedSchema(provider, modelName),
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
      const apiKeyRaw = this._resolveApiKeyRaw(declared);
      out.push({
        name,
        provider: declared.providerId,
        model: declared.model.id,
        label: declared.entry.label,
        apiKeyRaw,
        hasResolvedApiKey: hasResolvableApiKey(apiKeyRaw),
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
      if (hasResolvableApiKey(this._resolveApiKeyRaw(this._declared.get(name)!))) {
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
        // 解析 ${ENV_VAR} 引用
        if (typeof v === "string" && v.startsWith("${") && v.endsWith("}")) {
          const envName = v.slice(2, -1);
          const resolved = process.env[envName];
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
