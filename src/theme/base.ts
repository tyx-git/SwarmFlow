// 主题模式（ThemeMode）的唯一真实来源。
//
// 只支持三种主题：brief（默认）、dark、light。历史遗留值（default / dracula /
// nord / "auto"）在读取配置或解析命令参数时统一归一化，因此 UI 与持久层不会
// 出现第四种主题。
//
// TUI（external/opentui）通过 re-export 复用本文件，避免两处硬编码。

import { THEME_MODES, ThemeMode, DEFAULT_THEME_MODE } from '../env.js'


// 将值解析为主题模式；无法识别时返回 null。
export function parseThemeMode(value: string | undefined | null): ThemeMode | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  return THEME_MODES.includes(v as ThemeMode) ? (v as ThemeMode) : null;
}

// 把任意输入归一化为受支持的主题模式。空值、未知值与历史遗留值
// 其余值统一回退到默认主题 Brief。
export function normalizeThemeMode(value: unknown): ThemeMode {
  return parseThemeMode(typeof value === "string" ? value : undefined) ?? DEFAULT_THEME_MODE;
}
