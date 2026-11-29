// 构建期注入的版本号：scripts/build.mjs 用 esbuild --define 替换 __VERSION__；
// 开发期（tsx 直接运行）没有该符号，typeof 探测失败后回退到 0.0.0-dev。
declare const __VERSION__: string;
export const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev';

// 用户级配置目录名：实际路径为 ~/.sf（settings/base.ts 的 getSwarmflowHomeDir 拼接 homedir()）。
export const HOME_DIR = '.sf';
// 用户级设置文件名：位于 HOME_DIR 下，即 ~/.sf/settings.json。
export const SETTINGS = 'settings.json';

// 主题模式的唯一取值来源：theme/base.ts 与本文件共用，类型由 THEME_MODES 推导。
export type ThemeMode = (typeof THEME_MODES)[number];
export const THEME_MODES = ["brief", "dark", "light"] as const;
// 未配置或配置非法时使用的默认主题。
export const DEFAULT_THEME_MODE: ThemeMode = "brief";

// ------------------------------------------------------------------
// read_file 工具读取限额
// 工具入口的硬上限与单次结果预算；集中在此便于统一调整。
// ------------------------------------------------------------------

// 单个文本文件 50 MB：超过直接拒绝，避免把整个文件读进内存、撑爆上下文。
export const FILE_CONTENT_MAX_BYTES = 50 * 1024 * 1024;

// 单次调用最多 2000 行：工具结果的上下文预算，超出截断并提示用 start_line 翻页。
export const READ_MAX_LINES = 2000;

// 单次调用最多 160,000 字符：与行数上限共同约束一次返回的体积。
export const READ_MAX_CHARS = 160_000;

// 单行默认截断到 5000 字符：挡住压缩文件与超长日志行，可被 max_line_chars 覆盖。
export const READ_MAX_LINE_CHARS = 5000;

// max_line_chars 下限 80：再小的上限会让行内容失去可读性。
export const READ_LINE_CHARS_FLOOR = 80;

// max_line_chars 上限 160,000 - 1：再长的单行装不进单次字符预算。
export const READ_LINE_CHARS_CEILING = READ_MAX_CHARS - 1;

// 图片 20 MB：超过直接拒绝；base64 后体积还会再涨约 1/3。
export const READ_MAX_IMAGE_SIZE = 20 * 1024 * 1024;
