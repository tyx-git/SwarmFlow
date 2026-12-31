import createError from "@fastify/error";

/**
 * throw 层：进程内无法继续、必须中止当前调用链的错误。
 *
 * 分界（m00280 定稿）：
 * - **必须 throw**：配置缺失、无 API key、文件版本冲突、审批挂起、
 *   补丁计算失败、压缩无法继续。这些错误没有"结果"可言，调用方要么修复
 *   输入、要么换路径，不能当作工具输出交给模型。
 * - **必须转 data**：工具执行失败、命令拒绝、bash 非零退出、MCP 返回错误、
 *   hook 失败。这些是工具调用的一次结果，由 `ToolResult` 承载（见
 *   `src/providers/response.ts`），桥接点是 `toFailureResult`。
 *
 * 其余约定：
 * - 错误码只在 {@link ErrorCode} 定义一次，其他文件不得出现错误码字面量。
 * - {@link SystemError} 是唯一基类，**不设子类**：类别由 `code` 表达，
 *   载荷由 `details` 表达。判定写 `err.code === ErrorCode.X`。
 * - 这里没有 HTTP 表面，statusCode 传 0 让库把它归一为 undefined。
 */

const FastifyBase = (createError as unknown as { FastifyError: ErrorConstructor }).FastifyError;

/** 全仓唯一的错误码表；新增错误先在这里加一项。 */
export enum ErrorCode {
  /** 未分类的内部失败。 */
  Unclassified = "UNCLASSIFIED",
  /** 模型缺少可解析的 API key。 */
  MissingApiKey = "MISSING_API_KEY",
  /** 归档文件读取失败。 */
  ArchiveRead = "ARCHIVE_READ_FAILED",
  /** 行窗口参数越界。 */
  LineWindow = "LINE_WINDOW",
  /** 回合因网络原因被截断。 */
  TurnIncomplete = "TURN_INCOMPLETE",
  /** 路径安全检查拒绝。 */
  SafePath = "SAFE_PATH",
  /** 审批挂起，等待用户作答。 */
  AskPending = "ASK_PENDING",
  /** 压缩阶段没有可继续的上下文。 */
  CompactPhaseEmpty = "E_COMPACT_CONTINUATION_INVALID",
  /** 压缩达到回合上限。 */
  CompactTurnLimit = "E_COMPACT_TURN_LIMIT",
  /** 压缩后上下文没有变小。 */
  CompactNoReduction = "E_COMPACT_NO_REDUCTION",
  /** 工作区不足，无法压缩。 */
  CompactWorkspaceLow = "E_COMPACT_WORKSPACE_LOW",
  /** 需要先归档才能压缩。 */
  CompactArchiveRequired = "E_COMPACT_ARCHIVE_REQUIRED",
  /** 上下文预算参数非法。 */
  ContextBudgetInvalid = "E_CONTEXT_BUDGET_INVALID",
  /** 角色对应的模型无法解析。 */
  RoleModelResolution = "ROLE_MODEL_RESOLUTION",
  /** 子代理设置加载失败。 */
  SubagentSettings = "SUBAGENT_SETTINGS",
  /** 补丁解析失败。 */
  PatchParse = "PATCH_PARSE_FAILED",
  /** 补丁应用失败。 */
  PatchApply = "APPLY_PATCH_FAILED",
  /** 补丁替换计算失败。 */
  PatchCompute = "PATCH_COMPUTE_REPLACEMENTS_FAILED",
  /** 文件版本冲突。 */
  FileVersionConflict = "FILE_VERSION_CONFLICT",
  /** 工具参数校验失败。 */
  ToolArgInvalid = "TOOL_ARG_INVALID",
}

/** 错误载荷：领域数据统一放在 `details` 里，用它替代"每种错误一个子类"。 */
export type ErrorDetails = Record<string, unknown>;

const SystemErrorBase = createError(ErrorCode.Unclassified, "%s", 0, FastifyBase) as unknown as new (
  ...args: unknown[]
) => Error & { code: string; statusCode?: number };

/**
 * 全仓唯一的 throw 基类。
 *
 * 错误类型由 {@link ErrorCode} 表达，**不设子类**：领域载荷放进
 * {@link SystemError.details}，需要类型化读取时由该领域模块提供谓词，
 * 例如 `src/security/path.ts` 的
 * `isSafePathError(err): err is SystemError & { details: SafePathErrorDetails }`。
 * 判定一律写 `err instanceof SystemError && err.code === ErrorCode.X`，
 * 不要再用 `instanceof 领域错误类`。
 */
export class SystemError extends SystemErrorBase {
  /** 错误码；未显式指定时为 {@link ErrorCode.Unclassified}。 */
  readonly code: ErrorCode;
  /** 原始错误。不参与序列化，供日志与调试读取。 */
  readonly cause?: unknown;
  /** 领域载荷；各 {@link ErrorCode} 的键约定见枚举项注释。 */
  readonly details?: ErrorDetails;

  constructor(
    message: string,
    options: { code?: ErrorCode; cause?: unknown; details?: ErrorDetails } = {},
  ) {
    super(message);
    this.name = "SystemError";
    this.code = options.code ?? ErrorCode.Unclassified;
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.details !== undefined) this.details = options.details;
  }
}

/** 唯一的错误消息提取实现，替代散落的 `instanceof Error` 三元。 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
