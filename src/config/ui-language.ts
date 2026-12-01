import { loadGlobalSettings } from "./settings/io.js";
import { normalizeUiLanguage, DEFAULT_UI_LANGUAGE, type UiLanguage } from "../ui/index.js";

/**
 * 当前界面语言：读全局设置里的 `ui_language`（安装向导写入）。
 * 读取失败时回落默认语言，保证 UI 不会因为配置缺失而崩。
 */
export function getUiLanguage(homeDir?: string): UiLanguage {
  try {
    return normalizeUiLanguage(loadGlobalSettings(homeDir).ui_language);
  } catch {
    return DEFAULT_UI_LANGUAGE;
  }
}

