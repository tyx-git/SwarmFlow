// 构建期注入
declare const __VERSION__: string;
export const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev';

export type SealedSchema = string;

//常量
export const HOME_DIR = '.sf';
export const SETTINGS = 'settings.json'

export type ThemeMode = (typeof THEME_MODES)[number];
export const THEME_MODES = ["brief", "dark", "light"];
export const DEFAULT_THEME_MODE: ThemeMode = "brief";