/**
 * config 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export { getBundledAssetsDir, resolveAssetPaths } from "./asset-paths.js";
export { DEFAULT_THRESHOLDS } from "./compact-thresholds.js";
export type { ContextThresholds } from "./compact-thresholds.js";
export { getDotenvKey, setDotenvKey, unsetDotenvKey } from "./dotenv.js";
export { getSwarmflowHomeDir } from "./home-dir.js";
export { Config, settingsToMcpServers } from "./loader.js";
export { globalSettingsPath, loadGlobalSettings, loadLocalSettings, mergeSettings, persistCurrentModelSelection, saveGlobalSettingsPatch, saveSettings } from "./settings/io.js";
export { createGlobalTuiPreferences } from "./settings/tui-preferences.js";
export type { GlobalTuiPreferences } from "./settings/tui-preferences.js";
export type { CustomModelEntry, ProviderEntry, SwarmflowSettings } from "./settings/types.js";
export { THEME_MODES, normalizeThemeMode } from "./theme.js";
export type { ThemeMode } from "./theme.js";
export { THINKING_LEVEL_LIST } from "./thinking.js";
export { isSameUtcMinute, nowTimestamps, toLocalIsoFromUtc } from "./timestamps.js";
export type { MCPServerConfig, ModelApiKeySource, ModelConfig } from "./types.js";
export { getUiCommonColors } from "./ui-colors.js";

export { loadDotenv } from "./dotenv.js";
export { parseSettingsOverrides } from "./settings/io.js";
