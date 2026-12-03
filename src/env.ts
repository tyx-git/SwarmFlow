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

// ------------------------------------------------------------------
// bash 工具限额
// ------------------------------------------------------------------

// 默认 600 秒截止：命令一旦结束就返回，这不是固定等待时间。
export const BASH_MAX_TIMEOUT = 600;

// 单条流（stdout / stderr）最多保留 200,000 字符，超出部分写入溢出文件。
export const BASH_MAX_OUTPUT_CHARS = 200_000;

// 单条流最多缓存 10 MB：防止失控命令把内存吃光；超出直接丢弃并计数。
export const BASH_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

// 转后台时回填的同步阶段输出：每流最多 100,000 字符，避免结果本身过大。
export const BASH_SEED_OUTPUT_CHARS = 100_000;

// 溢出日志只保留最近 32 个，避免 `.tmp/bash-output` 无限增长。
export const BASH_SPILL_KEEP_LAST = 32;

// 后台交接失败时的兜底信号：必须杀掉进程，避免留下无人跟踪的孤儿进程。
export const BASH_TIMEOUT_KILL_SIGNAL: NodeJS.Signals = "SIGKILL";

// search_context工具限制
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;

// ------------------------------------------------------------------
// context 压缩阈值
// 单值来源：compact/threshold.ts 只负责组装成 CompactThresholds 对象。
// ------------------------------------------------------------------

// 上下文压缩的两极阈值（对齐 billion-context 的 nudge 分带）。
// 高压带起点：越过即进入压力带，可以开始自动压缩。
export const COMPACT_PRESSURE_PCT = 0.75;
// 紧急带起点：越过即无论能回收多少都必须压缩（跳过收益门槛与节拍）。
export const COMPACT_EMERGENCY_PCT = 0.95;
// 压力带的收益门槛：本次至少能回收「预算的 1%，且不超过 5000 token」才值得压缩。
// 紧急带不受此限制；否则「重新摘要一个等大的 summary」会形成零收益循环。
export const COMPACT_MIN_PRESSURE_BENEFIT_RATIO = 0.01;
export const COMPACT_MIN_PRESSURE_BENEFIT_CAP_TOKENS = 5_000;

// 压缩后至少保留预算的 40% 给后续工作，否则拒绝提交。
export const COMPACT_WORKSPACE_FLOOR_PCT = 0.4;

// 一批候选正文的字符下限，低于它不值得为压缩调一次摘要。
// 对齐 billion-context 的 compress.minCompressRange，但只作用于 manual：
// 高压带已有更强的收益门槛（5000 token 量级，约 20000 字符），紧急带必须能就地压缩。
export const COMPACT_MIN_RANGE_CHARS = 5_000;

// 单个 turn 自动压缩次数上限，防止压缩死循环。
export const COMPACT_MAX_AUTO_PER_TURN = 3;

// 单条摘要的下限与上限（字符）。
// 下限对齐 billion-context 的 compress.minSummaryLength：低于这个长度说明模型没真正
// 压缩，而是把正文换成了占位词，折叠掉几千 token 只换回一行字等于静默丢内容。
// 上限对齐 compress.maxSummaryLength：超过说明模型没压缩，直接拒绝提交。
export const COMPACT_MIN_SUMMARY_CHARS = 50;
export const COMPACT_MAX_SUMMARY_CHARS = 20_000;

// continuation 校验：长度与内容边界。
export const COMPACT_MIN_CONTINUATION_CHARS = 200;
export const COMPACT_MAX_CONTINUATION_CHARS = 16_000;

// 单次摘要请求的正文上限（字符）。超过就分批调用：一次请求塞进整个候选历史，
// 既会被上游按输出上限截断，也会让模型在长输入里丢掉细节。
export const COMPACT_SUMMARY_CALL_CHARS = 60_000;

// 单次压缩最多调几轮摘要。每轮只折叠「已经拿到合格摘要」的前缀，
// 剩下的留到下一轮——轮数上限防止模型反复失败时空转。
export const COMPACT_MAX_PHASE_ROUNDS = 10;

// ------------------------------------------------------------------
// data 层结果与工具权限
// ------------------------------------------------------------------

// data 层结果的模块标签：JSON 结果里的 code 字段标识产出模块。
// 目前只有工具模块；后续 storage/session/hook 等按模块追加。
export enum DataCode {
  Tools = "Tools",
}

// 工具权限模式：只读 / 自动审批可逆操作 / 完全权限。
export enum PermissionMode {
  ReadOnly = "read_only",
  Reversible = "reversible",
  Yolo = "yolo",
}

// 权限比较顺序：数值越大权限越高，用于判断会话模式能否执行某工具。
export const PERMISSION_MODE_ORDER: Record<PermissionMode, number> = {
  [PermissionMode.ReadOnly]: 0,
  [PermissionMode.Reversible]: 1,
  [PermissionMode.Yolo]: 2,
};