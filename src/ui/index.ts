/**
 * ui 模块的公共出口。
 *
 * 只做 re-export；模块外代码应从这里引用本模块。
 */

export type { CommandPickerResult } from "./command-picker.js";
export type { BashRewindEntry, ConversationEntry, ConversationEntryKind, RewindApplyResult, RewindPathMutation, RewindPlan } from "./contracts.js";
export type { CommandPickerPresentation, InputAreaPickerConfig } from "./picker.js";
export { DEFAULT_UI_LANGUAGE, UI_LANGUAGES, createUiText, getUiLanguage, hasUiText, normalizeUiLanguage, resolveCommandEchoDisplay } from "./text.js";
export type { UiLanguage, UiText } from "./text.js";
