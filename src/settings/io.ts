// settings.json 的加载、合并、命令行覆盖解析与保存。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SETTINGS } from "../env.js";
import { getSwarmflowHomeDir } from "./base.js";
import type { MCPServerConfig, ModelEntry, ProviderEntry, Settings } from "./base.js";
import { parseJsonc } from "../lib/jsonc.js";
import { isToolsFailure, isToolsSuccess } from "../error/base.js";
import { getLogger } from "../logging/index.js";

// 读取并解析一个 settings 文件。文件不存在时返回空对象；
// 解析失败时报告位置与原因，并以空对象继续启动。
function readSettingsFile(path: string): Settings {
  if (!existsSync(path)) return {};
  try {
    const parsed = parseJsonc<Settings>(readFileSync(path, "utf-8"));
    if (isToolsSuccess<Settings>(parsed)) return parsed.message;
    console.error(`[settings] ${path}: ${isToolsFailure(parsed) ? parsed.message : "invalid settings"}`);
  } catch (error) {
    console.error(`[settings] ${path}: ${String(error)}`);
  }
  return {};
}

// 从 ~/.sf/settings.json（JSONC）加载全局设置
export function loadGlobalSettings(homeDir?: string): Settings {
  return readSettingsFile(join(homeDir ?? getSwarmflowHomeDir(), SETTINGS));
}

// 加载项目本地设置，两层（冲突时 workspace 胜出）：
//   1. {projectStoreDir}/.swarmflow/settings.json（系统管理，可选）
//   2. {projectPath}/.swarmflow/settings.json（用户编写）
// 省略 projectStoreDir 时只读 workspace 层。
export function loadLocalSettings(projectPath: string, projectStoreDir?: string): Settings {
  const stored = projectStoreDir
    ? readSettingsFile(join(projectStoreDir, ".swarmflow", SETTINGS))
    : {};
  const workspace = readSettingsFile(join(projectPath, ".swarmflow", SETTINGS));
  return Object.keys(stored).length > 0 ? mergeSettings(stored, workspace) : workspace;
}

// 合并全局与本地设置：
//   - 标量、数组：本地覆盖全局
//   - mcp_servers：按键合并，本地键优先
//   - providers：只认全局，本地值被忽略
export function mergeSettings(global: Settings, local: Settings): Settings {
  const merged: Settings = { ...global };

  if (local.default_model !== undefined) merged.default_model = local.default_model;
  if (local.thinking_level !== undefined) merged.thinking_level = local.thinking_level;
  if (local.thinking_levels !== undefined) merged.thinking_levels = local.thinking_levels;
  if (local.context_budget_percent !== undefined) merged.context_budget_percent = local.context_budget_percent;
  if (local.theme_mode !== undefined) merged.theme_mode = local.theme_mode;
  if (local.diff_display !== undefined) merged.diff_display = local.diff_display;
  if (local.permission_mode !== undefined) merged.permission_mode = local.permission_mode;
  if (local.sub_agent_inherit_mcp !== undefined) merged.sub_agent_inherit_mcp = local.sub_agent_inherit_mcp;
  if (local.sub_agent_inherit_hooks !== undefined) merged.sub_agent_inherit_hooks = local.sub_agent_inherit_hooks;
  if (local.fork_inherit_prompt_cache_key !== undefined) {
    merged.fork_inherit_prompt_cache_key = local.fork_inherit_prompt_cache_key;
  }
  if (local.disabled_skills !== undefined) merged.disabled_skills = local.disabled_skills;
  if (local.diagnostics !== undefined) merged.diagnostics = local.diagnostics;

  if (local.mcp_servers) {
    merged.mcp_servers = { ...merged.mcp_servers, ...local.mcp_servers };
  }

  return merged;
}

// 解析进程本地的 `-c key=value` 覆盖项。只允许上下文预算，且不会被持久化。
export function parseSettingsOverrides(overrides: readonly string[] = []): Settings {
  const settings: Settings = {};

  for (const override of overrides) {
    const eq = override.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid -c override '${override}'. Expected key=value.`);
    }

    const key = override.slice(0, eq).trim();
    const rawValue = override.slice(eq + 1).trim();

    switch (key) {
      case "context_budget_percent": {
        const value = Number(rawValue);
        if (!Number.isFinite(value)) {
          throw new Error("context_budget_percent override must be a number.");
        }
        settings.context_budget_percent = value;
        break;
      }
      default:
        throw new Error(`Unsupported -c override '${key}'.`);
    }
  }

  return settings;
}

// 保存 settings.json（全局或本地）。原子写入，只写已定义的字段。
export function saveSettings(settings: Settings, filePath: string): void {
  const logger = getLogger("settings");
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = filePath + ".tmp";
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(settings)) {
      if (value !== undefined) clean[key] = value;
    }
    writeFileSync(tmp, JSON.stringify(clean, null, 2));
    renameSync(tmp, filePath);
  } catch (error) {
    // 磁盘满、权限不足等写盘失败：记现场后交给调用方决定是否中止
    logger.error({ err: error, path: filePath }, "保存 settings 失败");
    throw error;
  }
}

// 将部分更新合并到全局 settings.json
export function saveGlobalSettingsPatch(patch: Partial<Settings>, homeDir?: string): void {
  const existing = loadGlobalSettings(homeDir);
  saveSettings({ ...existing, ...patch }, globalSettingsPath(homeDir));
}

// 保存当前供应商下最近使用的模型与思考深度
export function persistCurrentModelSelection(
  selection: {
    provider: string;
    model: string;
    configName?: string;
    thinkingDepth?: string;
  },
  homeDir?: string,
): void {
  const provider = selection.provider.trim();
  const model = selection.model.trim();
  if (!provider || !model) return;

  const settings = loadGlobalSettings(homeDir);
  const existingProvider = settings.providers?.[provider] ?? {};
  saveGlobalSettingsPatch({
    providers: {
      ...(settings.providers ?? {}),
      [provider]: {
        ...existingProvider,
        currentModel: {
          model,
          ...(selection.configName ? { configName: selection.configName } : {}),
          ...(selection.thinkingDepth ? { thinkingDepth: selection.thinkingDepth } : {}),
        },
      },
    },
  }, homeDir);
}

// 获取全局 settings.json 路径
export function globalSettingsPath(homeDir?: string): string {
  return join(homeDir ?? getSwarmflowHomeDir(), SETTINGS);
}

// 获取项目本地 settings.json 路径
export function localSettingsPath(projectPath: string): string {
  return join(projectPath, ".swarmflow", SETTINGS);
}

// 把 settings 的 providers / mcp_servers 转成 Config 与 MCP 客户端期望的形状。
// 这里只做结构转换（补齐必填项、展开 MCP 的 ${ENV}），不解析 API Key。
export function settingsToConfigInputs(settings: Settings): {
  providerEnvVars: Record<string, string>;
  // 云端供应商的用户模型目录；默认值由解析模型时补
  providerModels: Record<string, ModelEntry[]>;
  // 端点型供应商，原样透传；协议等默认值由解析模型时补
  localProviders: Record<string, ProviderEntry>;
  mcpServers: MCPServerConfig[];
} {
  const providerEnvVars: Record<string, string> = {};
  const providerModels: Record<string, ModelEntry[]> = {};
  const localProviders: Record<string, ProviderEntry> = {};

  for (const [id, entry] of Object.entries(settings.providers ?? {})) {
    const models = [...(entry.models ?? [])];
    // 上次使用的模型可能不在 models 里（例如手工改过配置），补一个默认项
    const lastModel = entry.currentModel?.model;
    if (lastModel && !models.some((m) => m.id === lastModel)) {
      models.push({ id: lastModel, context_length: 128_000 });
    }

    if (entry.base_url) {
      if (models.length > 0 || entry.model) {
        localProviders[id] = models.length > 0 ? { ...entry, models } : entry;
      }
      continue;
    }

    if (entry.api_key_env) providerEnvVars[id] = entry.api_key_env;
    if (models.length > 0) providerModels[id] = models;
  }

  const mcpServers: MCPServerConfig[] = [];
  for (const [name, cfg] of Object.entries(settings.mcp_servers ?? {})) {
    if (!cfg || cfg.disabled) continue;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(cfg.env ?? {})) {
      if (typeof value !== "string") continue;
      // 解析 ${ENV_VAR} 引用；变量不存在时该项不注入
      if (value.startsWith("${") && value.endsWith("}")) {
        const resolved = process.env[value.slice(2, -1)];
        if (resolved !== undefined) env[key] = resolved;
        continue;
      }
      env[key] = value;
    }
    mcpServers.push({
      name,
      transport: cfg.transport ?? "stdio",
      command: cfg.command ?? "",
      args: cfg.args ?? [],
      url: cfg.url ?? "",
      env,
      env_allowlist: cfg.env_allowlist,
      sensitive_tools: cfg.sensitive_tools,
    });
  }

  return { providerEnvVars, providerModels, localProviders, mcpServers };
}
