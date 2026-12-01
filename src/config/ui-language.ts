import { loadGlobalSettings } from "./settings/io.js";
import { normalizeUiLanguage, type UiLanguage } from "../ui/index.js";

/** 当前界面语言：读全局设置里的 `ui_language`（安装向导写入）。 */
export function getUiLanguage(homeDir?: string): UiLanguage {
  return normalizeUiLanguage(loadGlobalSettings(homeDir).ui_language);
}

