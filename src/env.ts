/**
 * 可配置常量集中处。
 *
 * 约定：
 * - 这里只放“可调参数”：版本、目录/文件名、主题/语言、工具限额、网络超时与
 *   重试、模型默认值、会话/上下文阈值。
 * - 协议标记、正则、i18n 文案、工具 schema/描述、供应商端点仍留在各自的领域文件。
 * - 本文件是纯数据模块：除 package.json 外不 import 任何 src 模块，避免循环依赖。
 */

import pkg from "../package.json" with { type: "json" };

// =============================================================================
// 身份与版本
// =============================================================================

/**
 * SwarmFlow 版本号。
 *
 * 从 package.json 的 version 字段读取；空值回退为 "0.0.0"。
 * 源码、dist 与 SEA 运行时都通过相对路径解析同一份 package.json。
 */
export const VERSION = typeof pkg.version === "string" && pkg.version.trim() !== ""
  ? pkg.version
  : "0.0.0";

// =============================================================================
// 目录与文件名
// =============================================================================

/**
 * SwarmFlow 目录名。
 *
 * 同时用于用户主目录（~/.swarmflow）与项目内扩展目录（{project}/.swarmflow）。
 */
export const SWARMFLOW_DIR_NAME = ".swarmflow";

/** 用户级设置文件名：~/.swarmflow/settings.json。 */
export const SETTINGS_FILENAME = "settings.json";

/** 密钥文件名：~/.swarmflow/.env。 */
export const ENV_FILENAME = ".env";

/** 全局 MCP 配置文件名：~/.swarmflow/mcp.json。 */
export const MCP_CONFIG_FILENAME = "mcp.json";

/** 项目 MCP 配置文件名：{project}/.mcp.json。 */
export const PROJECT_MCP_CONFIG_FILENAME = ".mcp.json";

/** 权限规则文件名：permissions.json。 */
export const PERMISSIONS_FILENAME = "permissions.json";

/** 会话活动日志文件名：log.jsonl。 */
export const LOG_JSONL_FILENAME = "log.jsonl";

/** 会话索引文件名：log.index.jsonl。 */
export const TURN_INDEX_FILENAME = "log.index.jsonl";

/** 任务存储文件名：tasks.json。 */
export const TASKS_FILENAME = "tasks.json";

/** 回滚日志文件名：rewind-journal.json。 */
export const REWIND_JOURNAL_FILENAME = "rewind-journal.json";

/** 子代理配置文件名：subagent.json。 */
export const SUBAGENT_SETTINGS_FILENAME = "subagent.json";

/** TUI 诊断日志文件名：opentui-diag.jsonl。 */
export const OPENTUI_DIAG_FILENAME = "opentui-diag.jsonl";

/** 冷归档目录名：archived_sessions。 */
export const COLD_ARCHIVE_DIR = "archived_sessions";

/** 封存态目录名：sealed。 */
export const SEALED_DIR = "sealed";

/** 封存态文件后缀。 */
export const SEALED_SUFFIX = ".json.gz";

/** 大工具结果全文目录（相对会话目录）。 */
export const PERSISTED_TOOL_OUTPUT_DIR = "artifacts/agent-outputs";

/** 图片外置目录（相对会话目录）。 */
export const PERSISTED_IMAGES_DIR = "images";

/** 项目存储目录名：projects。 */
export const PROJECTS_DIR_NAME = "projects";

/** 技能目录名：skills。 */
export const SKILLS_DIR_NAME = "skills";

/** 钩子目录名：hooks。 */
export const HOOKS_DIR_NAME = "hooks";

/** 提示词目录名：prompts。 */
export const PROMPTS_DIR_NAME = "prompts";

/** 模板目录名：templates（与 prompts 拼接为 prompts/templates）。 */
export const TEMPLATES_DIR_NAME = "templates";

/** 会话工件目录名：artifacts。 */
export const ARTIFACTS_DIR_NAME = "artifacts";

/** 后台 shell 目录名：shells。 */
export const SHELLS_DIR_NAME = "shells";

/** 子代理目录名：agents。 */
export const AGENTS_DIR_NAME = "agents";

/** 浏览器预览目录名：chrome。 */
export const CHROME_DIR_NAME = "chrome";

/** 文件日志目录名：logs。 */
export const LOGS_DIR_NAME = "logs";

/** 全局记忆文件名：MEMORY.md。 */
export const GLOBAL_MEMORY_FILE = "MEMORY.md";

/** 项目记忆文件名：AGENTS.md。 */
export const PROJECT_MEMORY_FILE = "AGENTS.md";

// =============================================================================
// 主题与界面语言
// =============================================================================

/** 可用主题模式。 */
export const THEME_MODES = ["brief", "dark", "light"] as const;

export type ThemeMode = (typeof THEME_MODES)[number];

/** 默认主题：Brief。 */
export const DEFAULT_THEME_MODE: ThemeMode = "brief";

/** 受支持的界面语言。 */
export const UI_LANGUAGES = ["zh", "en"] as const;

export type UiLanguage = (typeof UI_LANGUAGES)[number];

/** 默认界面语言：中文。 */
export const DEFAULT_UI_LANGUAGE: UiLanguage = "zh";

// =============================================================================
// 工具限额
// =============================================================================

/** grep/glob 单次搜索的墙钟预算；native 与 JS 回退共用。 */
export const SEARCH_BUDGET_MS = 15_000;

/** bash 超时硬上限（秒）。 */
export const BASH_MAX_TIMEOUT = 600;

/** 单条流（stdout/stderr）保留的字符上限。 */
export const BASH_MAX_OUTPUT_CHARS = 200_000;

/** 超时后用于终止进程的信号。 */
export const BASH_TIMEOUT_KILL_SIGNAL: NodeJS.Signals = "SIGKILL";

/** 读取、编辑、写入共用的单文件内容上限。 */
export const FILE_CONTENT_MAX_BYTES = 50 * 1024 * 1024;

/** 单次读取熔断行数。 */
export const READ_MAX_LINES = 2000;

/** 单次读取的字符上限。 */
export const READ_MAX_CHARS = 160_000;

/** 默认单行字符上限。 */
export const READ_MAX_LINE_CHARS = 5000;

/** max_line_chars 可接受的最小值。 */
export const READ_LINE_CHARS_FLOOR = 80;

/** max_line_chars 的硬上限。 */
export const READ_LINE_CHARS_CEILING = READ_MAX_CHARS - 1;

/** 单张图片大小上限。 */
export const READ_MAX_IMAGE_SIZE = 20 * 1024 * 1024;

/** 搜索最大目录深度。 */
export const SEARCH_MAX_DEPTH = 8;

/** 搜索最多扫描的文件数。 */
export const SEARCH_MAX_FILES = 5_000;

/** 搜索单文件大小上限。 */
export const SEARCH_MAX_FILE_SIZE = 1 * 1024 * 1024;

/** 搜索扫描文本合计上限。 */
export const SEARCH_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/** 单个搜索 pattern 的长度上限。 */
export const SEARCH_MAX_PATTERN_LENGTH = 300;

/** 多 pattern 合并的上限。 */
export const SEARCH_MAX_PATTERNS = 16;

/** 搜索结果默认行数/文件数。 */
export const SEARCH_DEFAULT_HEAD_LIMIT = 100;

/** content 模式下每个文件默认返回的行数。 */
export const SEARCH_DEFAULT_PER_FILE_LIMIT = 15;

/** 搜索结果单行截断上限。 */
export const SEARCH_LINE_MAX_CHARS = 2_000;

/** 搜索结果整体输出上限。 */
export const SEARCH_OUTPUT_CHAR_CAP = 60_000;

/** rg --json 事件流的原始预算。 */
export const SEARCH_NATIVE_JSON_RAW_CAP = 2_000_000;

/** 搜索子进程保留的 stderr 尾部字符数。 */
export const SEARCH_STDERR_TAIL_CHARS = 10_000;

/** list_dir 默认条目数。 */
export const LIST_MAX_ENTRIES_DEFAULT = 200;

/** list_dir 条目数硬上限。 */
export const LIST_MAX_ENTRIES_CAP = 2_000;

/** list_dir 默认深度。 */
export const LIST_MAX_DEPTH_DEFAULT = 2;

/** list_dir 深度硬上限。 */
export const LIST_MAX_DEPTH_CAP = 6;

/** glob 默认返回数。 */
export const GLOB_DEFAULT_LIMIT = 200;

/** glob 返回数硬上限。 */
export const GLOB_MAX_LIMIT = 1_000;

/** glob 最多扫描文件数。 */
export const GLOB_MAX_FILES_SCANNED = 50_000;

/** glob 最大目录深度。 */
export const GLOB_MAX_DEPTH = 16;

/** bash 溢出文件保留数量。 */
export const BASH_SPILL_KEEP_LAST = 32;

/** 附件预览字符上限。 */
export const PREVIEW_CHAR_LIMIT = 5000;

/** 附件代码预览行数上限。 */
export const CODE_LINE_LIMIT = 50;

/** 文本附件大小上限。 */
export const MAX_TEXT_FILE_SIZE = 50 * 1024 * 1024;

/** 图片附件大小上限。 */
export const MAX_IMAGE_FILE_SIZE = 50 * 1024 * 1024;

/** 图片压缩后的长边上限（像素）。 */
export const IMAGE_MAX_LONG_EDGE = 2000;

/** 图片压缩后的文件大小上限。 */
export const IMAGE_MAX_BYTES = 4.5 * 1024 * 1024;

/** web_fetch 请求超时。 */
export const WEB_FETCH_TIMEOUT_MS = 30_000;

/** web_fetch 原始 HTML 大小上限。 */
export const WEB_FETCH_MAX_CONTENT_LENGTH = 5 * 1024 * 1024;

/** web_fetch 返回文本的字符上限。 */
export const WEB_FETCH_OUTPUT_MAX_CHARS = 100_000;

/** Jina Reader 前缀。 */
export const JINA_READER_PREFIX = "https://r.jina.ai/";

/** web_fetch 本地重定向次数上限。 */
export const WEB_FETCH_MAX_REDIRECTS = 10;

/** jq 输入 JSON 大小上限。 */
export const JSON_QUERY_MAX_INPUT_BYTES = 50 * 1024 * 1024;

/** jq 输出字符上限。 */
export const JSON_QUERY_MAX_OUTPUT_CHARS = 80_000;

/** jq 查询表达式长度上限。 */
export const JSON_QUERY_MAX_LENGTH = 2_000;

/** jq 进程超时。 */
export const JQ_TIMEOUT_MS = 8_000;

/** find_symbol 默认返回数。 */
export const SYMBOL_SEARCH_MAX_RESULTS = 200;

/** find_symbol 最多扫描文件数。 */
export const SYMBOL_SEARCH_MAX_FILES = 5_000;

/** find_symbol 单文件大小上限。 */
export const SYMBOL_SEARCH_MAX_FILE_SIZE = 2 * 1024 * 1024;

/** find_symbol 最大目录深度。 */
export const SYMBOL_SEARCH_MAX_DEPTH = 16;

/** find_symbol pattern 长度上限。 */
export const SYMBOL_SEARCH_MAX_PATTERN_LENGTH = 200;

/** find_symbol 单行返回长度上限。 */
export const SYMBOL_SEARCH_LINE_MAX_CHARS = 1_000;

/** web_search 请求超时。 */
export const WEB_SEARCH_TIMEOUT_MS = 25_000;

/** 单条搜索摘要的字符上限。 */
export const SEARCH_RESULT_MAX_EXCERPT_CHARS = 2_400;

/** 软截断判断的向前窥视字符数。 */
export const SEARCH_RESULT_SOFT_LOOKAHEAD_CHARS = 200;

/** 单条结果最多展示的摘要条数。 */
export const SEARCH_RESULT_MAX_VISIBLE_EXCERPTS = 3;

/** patch 展示的行数上限。 */
export const PATCH_MAX_DISPLAY_LINES = 2000;

// =============================================================================
// 网络、超时与重试
// =============================================================================

/** HTTP 请求超时。 */
export const HTTP_TIMEOUT_MS = 15_000;

/** 每个回合的最大网络错误重试次数。 */
export const MAX_NETWORK_RETRIES = 5;

/** 网络重试退避基数。 */
export const RETRY_BASE_DELAY_MS = 5_000;

/** 单次退避等待上限。 */
export const RETRY_MAX_DELAY_MS = 120_000;

/** “回合未完成”的最大重掷次数。 */
export const MAX_INCOMPLETE_TURN_RETRIES = 3;

/** 未完成回合重掷的退避基数。 */
export const INCOMPLETE_RETRY_BASE_DELAY_MS = 500;

/** OpenAI 认证服务地址。 */
export const OPENAI_AUTH_ISSUER = "https://auth.openai.com";

/** OpenAI OAuth 客户端 ID。 */
export const OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

/** OpenAI OAuth token 端点。 */
export const OPENAI_TOKEN_URL = `${OPENAI_AUTH_ISSUER}/oauth/token`;

/** OpenAI OAuth authorize 端点。 */
export const OPENAI_AUTHORIZE_URL = `${OPENAI_AUTH_ISSUER}/oauth/authorize`;

/** OpenAI 设备码申请端点。 */
export const OPENAI_DEVICE_CODE_URL = `${OPENAI_AUTH_ISSUER}/api/accounts/deviceauth/usercode`;

/** OpenAI 设备码轮询端点。 */
export const OPENAI_DEVICE_POLL_URL = `${OPENAI_AUTH_ISSUER}/api/accounts/deviceauth/token`;

/** OpenAI 设备验证页地址。 */
export const OPENAI_DEVICE_VERIFY_URL = `${OPENAI_AUTH_ISSUER}/codex/device`;

/** OpenAI 设备授权回调地址。 */
export const OPENAI_DEVICE_REDIRECT_URI = `${OPENAI_AUTH_ISSUER}/deviceauth/callback`;

/** Codex API 基础地址。 */
export const OPENAI_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

/** PKCE 回调监听端口。 */
export const PKCE_CALLBACK_PORT = 1455;

/** PKCE 回调监听地址。 */
export const PKCE_CALLBACK_HOST = "127.0.0.1";

/** PKCE 回调地址。 */
export const PKCE_REDIRECT_URI = `http://localhost:${PKCE_CALLBACK_PORT}/auth/callback`;

/** PKCE 授权 scope。 */
export const PKCE_SCOPES = "openid profile email offline_access";

/** 令牌过期前提前刷新的秒数。 */
export const OPENAI_REFRESH_SKEW_SECONDS = 120;

/** 等待用户完成登录的最大时间。 */
export const OPENAI_AUTH_TIMEOUT_MS = 15 * 60 * 1000;

/** 钩子命令默认超时。 */
export const HOOK_DEFAULT_TIMEOUT_MS = 10_000;

/** bash 权限解析默认超时。 */
export const BASH_PARSE_TIMEOUT_MS = 50;

/** 本地 provider 模型发现请求超时。 */
export const PROVIDER_DISCOVERY_TIMEOUT_MS = 5_000;

/** 自定义 provider 端点/模型探测超时。 */
export const PROVIDER_PROBE_TIMEOUT_MS = 6_000;

/** Codex 用量轮询间隔。 */
export const USAGE_POLL_INTERVAL_MS = 60_000;

/** Codex 用量请求超时。 */
export const USAGE_REQUEST_TIMEOUT_MS = 10_000;

/** 剪贴板脚本等待超时。 */
export const CLIPBOARD_SCRIPT_TIMEOUT_MS = 2_000;

/** 剪贴板工具进程超时。 */
export const CLIPBOARD_TOOL_TIMEOUT_MS = 5_000;

// =============================================================================
// 模型、上下文与会话阈值
// =============================================================================

/** 固定采样温度：编码/工具调用场景取 0。 */
export const DEFAULT_TEMPERATURE = 0;

/** 后台 shell 详细视图默认读取的末尾字符数。 */
export const SHELL_DETAIL_DEFAULT_MAX_CHARS = 16_000;

/** 后台 shell 详细视图读取的最小字符数。 */
export const SHELL_DETAIL_MIN_CHARS = 500;

/** 默认输出 token 上限。 */
export const DEFAULT_MAX_TOKENS = 32_000;

/** 默认上下文长度。 */
export const DEFAULT_CONTEXT_LENGTH = 128_000;

/** 小上下文回退值。 */
export const SMALL_CONTEXT_LENGTH = 32_768;

/** 自定义 provider 的上下文长度候选。 */
export const CONTEXT_LENGTH_OPTIONS = [8192, 32768, 65536, 131072, 200000, 1_000_000] as const;

/** 自动上下文压缩阈值。 */
export const DEFAULT_THRESHOLDS = {
  compact_before_turn: 80,
  compact_mid_turn: 80,
} as const;

/** 工具参数流式预览的 TUI 同步间隔。 */
export const STREAM_PARTIAL_UPDATE_INTERVAL_MS = 100;

/** 小于该字节数的参数逐 chunk 更新预览。 */
export const STREAM_PARTIAL_ALWAYS_UPDATE_BYTES = 4 * 1024;

/** idle GC 的最小触发间隔。 */
export const IDLE_GC_MIN_INTERVAL_MS = 10_000;

/** 子会话结算等待超时。 */
export const CHILD_SETTLE_TIMEOUT_MS = 3_000;

/** /reviewer 的 git 命令超时。 */
export const REVIEW_GIT_TIMEOUT_MS = 5_000;

/** /reviewer 的短 git 命令超时。 */
export const REVIEW_GIT_SHORT_TIMEOUT_MS = 3_000;

/** 单次 compact phase 的最大轮数。 */
export const MAX_COMPACT_PHASE_ROUNDS = 10;

/** 同一回合内自动压缩的硬上限。 */
export const MAX_AUTO_COMPACTS_PER_TURN = 3;

/** continuation 的最小长度。 */
export const MIN_CONTINUATION_CHARS = 200;

/** continuation 的硬上限。 */
export const MAX_CONTINUATION_CHARS = 16_000;

/** 逐字 tail 的用户输入上限。 */
export const VERBATIM_USER_CAP = 4_000;

/** 逐字 tail 的助手输出上限。 */
export const VERBATIM_ASSISTANT_CAP = 4_000;

/** 逐字 tail 的工具输出上限。 */
export const VERBATIM_TOOL_CAP = 2_000;

/** 短会话自动建索引的条目上限。 */
export const TURN_INDEX_AUTOCREATE_MAX_ENTRIES = 5000;

/** 历史分页默认条目数。 */
export const HISTORY_PAGE_DEFAULT_ENTRIES = 200;

/** TUI 历史分页每页条目数。 */
export const TUI_HISTORY_PAGE_ENTRIES = 200;

/** TUI 历史分页每页字节数。 */
export const TUI_HISTORY_PAGE_BYTES = 2 * 1024 * 1024;

/** 已加载历史页的常驻上限。 */
export const HISTORY_PAGE_CACHE_BYTES = 8 * 1024 * 1024;

/** 反向扫描文件块大小。 */
export const SCAN_BLOCK_BYTES = 64 * 1024;

/** 封存态内联预算。 */
export const SEALED_INLINE_BUDGET_BYTES = 4096;

/** 单个工具结果内联到日志的最大字节数。 */
export const PERSISTED_TOOL_OUTPUT_MAX_BYTES = 64 * 1024;

/** 任务快照展示的已完成任务上限。 */
export const TASK_SNAPSHOT_MAX_COMPLETED = 5;

/** 子任务续跑次数上限。 */
export const RESUME_MAX_ATTEMPTS = 2;

/** 续跑门槛：最少工具调用数。 */
export const RESUME_MIN_TOOL_CALLS = 10;

/** 续跑门槛：最少输入 token。 */
export const RESUME_MIN_TOKENS_IN = 30_000;

/** 单回合最大激活次数。 */
export const MAX_ACTIVATIONS_PER_TURN = 30;

/** 后台 shell 归档保留数量。 */
export const SHELL_ARCHIVE_KEEP_LAST = 8;

/** 后台 shell 杀进程升级等待。 */
export const KILL_ESCALATE_MS = 1_500;

/** 后台 shell 杀进程等待。 */
export const KILL_WAIT_MS = 3_000;

/** 后台 shell 杀进程兜底等待。 */
export const KILL_FALLBACK_MS = 500;

/** 子代理返回内容截断上限。 */
export const SUB_AGENT_OUTPUT_LIMIT = 12_000;

/** 系统提示外部上下文总预算。 */
export const SYSTEM_CONTEXT_BUDGET_BYTES = 32 * 1024;

/** 全局记忆注入预算。 */
export const GLOBAL_MEMORY_BUDGET_BYTES = 8 * 1024;

/** 项目记忆注入预算。 */
export const PROJECT_MEMORY_BUDGET_BYTES = 16 * 1024;

/** skills 列表注入预算。 */
export const SKILLS_LISTING_BUDGET_BYTES = 8 * 1024;

/** 段落标题与分隔符预留空间。 */
export const SECTION_OVERHEAD_RESERVE_BYTES = 1024;

/** 全局记忆文件行数上限。 */
export const MEMORY_MAX_LINES = 40;

/** 全局记忆单行长度上限。 */
export const MEMORY_MAX_LINE_CHARS = 120;

/** 全局记忆总字节上限。 */
export const MEMORY_MAX_BYTES = 3072;

/** agent_result 的 TUI 预览行数上限。 */
export const AGENT_RESULT_TUI_PREVIEW_LINES = 8;

/** 压缩窗口折叠边界。 */
export const DEFAULT_COMPACT_FOLD_THRESHOLD = 3;

/** 长粘贴折叠的行数阈值。 */
export const LONG_PASTE_LINE_THRESHOLD = 15;

/** 粘贴预览的字符数。 */
export const PASTE_PREVIEW_CHARS = 20;
