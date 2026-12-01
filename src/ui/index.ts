/** ui 模块的公共出口；仅重导出本模块实现。 */

export { getUiCommonColors } from "./colors.js";
export type { UiColorCommonTokens } from "./colors.js";
export { acceptCommandPickerSelection, createCommandPicker, exitCommandPickerCustomInput, exitCommandPickerLevel, getCommandPickerLevel, getCommandPickerPath, getCommandPickerVisibleRange, isCommandPickerActive, isCommandPickerCustomInputOption, moveCommandPickerSelection, setCommandPickerNote, setCommandPickerSelection, toggleCommandPickerNoteEditing } from "./command-picker.js";
export type { CommandPickerAcceptResult, CommandPickerResult, CommandPickerState } from "./command-picker.js";
export type { BashRewindEntry, ConversationEntry, ConversationEntryKind, LaunchOptions, RewindApplyResult, RewindPathMutation, RewindPlan, Session as TuiSession } from "./contracts.js";
export { enqueueDeferredCommand, takeReadyDeferredCommand } from "./deferred-command.js";
export type { DeferredCommand } from "./deferred-command.js";
export { TurnPasteCounter, classifyPastedText } from "./input/paste.js";
export type { CommandPickerPresentation, InputAreaPickerConfig } from "./picker.js";
export { DEFAULT_UI_LANGUAGE, UI_LANGUAGES, createUiText, hasUiText, normalizeUiLanguage, resolveCommandEchoDisplay } from "./text.js";
export type { UiLanguage, UiText } from "./text.js";
