import { SystemError, ErrorCode, errorMessage } from "../lib/index.js";
import type { ModelConfig } from "../config/index.js";
import { resolvePersistedModelSelection, type PersistedModelSelection } from "../models/index.js";
import { isAgentRoleId, type AgentRole } from "./subagent-settings.js";
import type { SessionLike } from "./contract.js";
import type { SubagentSettings } from "./subagent-settings.js";

export interface ResolvedRoleModel {
  role: string;
  source: "role" | "queen" | "persisted";
  configName: string;
  provider: string;
  selectionKey: string;
  modelId: string;
  modelConfig: ModelConfig;
  thinkingLevel: string;
}

export interface PersistedRoleModelSelection extends PersistedModelSelection {
  thinkingLevel?: string;
}

/** `RoleModelResolution` 的 `details`。 */
export interface RoleModelResolutionErrorDetails {
  role: string;
}

/** 构造一次角色模型解析失败。 */
export function roleModelResolutionError(
  role: string,
  detail: string,
  cause?: unknown,
): SystemError {
  return new SystemError(`Configured model for role '${role}' cannot be resolved: ${detail}`, {
    code: ErrorCode.RoleModelResolution,
    cause,
    details: { role },
  });
}

/** 判定角色模型解析失败。 */
export function isRoleModelResolutionError(
  err: unknown,
): err is SystemError & { details: RoleModelResolutionErrorDetails } {
  return err instanceof SystemError && err.code === ErrorCode.RoleModelResolution;
}

export function resolveInheritedThinkingLevel(session: SessionLike): string {
  const runtimeLevel = session.thinkingLevel;
  if (typeof runtimeLevel === "string" && runtimeLevel && runtimeLevel !== "none") {
    return runtimeLevel;
  }

  const preferredLevel = session.getGlobalPreferences?.()?.thinkingLevel;
  return typeof preferredLevel === "string" && preferredLevel && preferredLevel !== "none"
    ? preferredLevel
    : "off";
}

/** 按各角色的会话设置解析模型，未设置时沿用当前 Queen 的模型。 */
export function resolveRoleModel(
  session: SessionLike,
  role: string,
  settings?: SubagentSettings,
  persistedSelection?: PersistedRoleModelSelection,
): ResolvedRoleModel {
  if (persistedSelection) {
    try {
      const resolved = resolvePersistedModelSelection(session, persistedSelection);
      return {
        role,
        source: "persisted",
        configName: resolved.selectedConfigName,
        provider: resolved.modelProvider,
        selectionKey: resolved.modelSelectionKey,
        modelId: resolved.modelId,
        modelConfig: session.config.getModel(resolved.selectedConfigName),
        thinkingLevel: persistedSelection.thinkingLevel || "off",
      };
    } catch (error) {
      const detail = errorMessage(error);
      throw roleModelResolutionError(role, `saved child-session model cannot be restored: ${detail}`, error);
    }
  }

  const effectiveSettings = settings ?? session.getSubagentSettings?.();
  const roleSettings = isAgentRoleId(role) ? effectiveSettings?.roles[role as AgentRole] : undefined;
  if (!roleSettings) {
    const modelConfig = session.primaryAgent.modelConfig as ModelConfig;
    return {
      role,
      source: "queen",
      configName: modelConfig.name ?? "",
      provider: modelConfig.provider,
      selectionKey: modelConfig.model,
      modelId: modelConfig.model,
      modelConfig,
      thinkingLevel: resolveInheritedThinkingLevel(session),
    };
  }

  try {
    const resolved = resolvePersistedModelSelection(session, {
      modelConfigName: roleSettings.config_name,
      modelProvider: roleSettings.provider,
      modelSelectionKey: roleSettings.selection_key,
      modelId: roleSettings.model_id,
    });
    return {
      role,
      source: "role",
      configName: resolved.selectedConfigName,
      provider: resolved.modelProvider,
      selectionKey: resolved.modelSelectionKey,
      modelId: resolved.modelId,
      modelConfig: session.config.getModel(resolved.selectedConfigName),
      thinkingLevel: roleSettings.thinking_level,
    };
  } catch (error) {
    const detail = errorMessage(error);
    throw roleModelResolutionError(role, detail, error);
  }
}
