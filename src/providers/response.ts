/** provider 统一响应的值对象：用量、响应体、工具执行结果。 */

import { ErrorCode } from "../lib/index.js";
import type { ThinkingArtifact } from "./artifact.js";

import { type StopReason } from "./stop-reason.js";
import { type Citation, type ToolCall } from "./types.js";

/** Token 用量跟踪器。 */
export class Usage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /** provider 响应是否提供了缓存读取指标。 */
  cacheSupported: boolean;

  constructor(inputTokens = 0, outputTokens = 0, cacheCreationTokens = 0, cacheReadTokens = 0, cacheSupported = false) {
    this.inputTokens = inputTokens;
    this.outputTokens = outputTokens;
    this.cacheCreationTokens = cacheCreationTokens;
    this.cacheReadTokens = cacheReadTokens;
    this.cacheSupported = cacheSupported || cacheCreationTokens > 0;
  }

  get totalTokens(): number {
    return this.inputTokens + this.outputTokens;
  }
}

/** 任意提供者的统一响应。 */
export class ProviderResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  raw: unknown;
  reasoningContent: string;
  reasoningState: unknown;
  thinkingArtifact: ThinkingArtifact | null;
  citations: Citation[];
  extra: Record<string, unknown>;
  /** 归一化终止原因；null = 该 provider 未暴露终止信息。 */
  stopReason: StopReason | null;
  /**
   * 流式 provider 实际产出的事件数；只在 `incomplete_stream` 时用来区分
   * "网关压根没返回 event-stream"（0）与"流到一半被截断"（>0）。
   */
  streamEventCount: number | null;

  constructor(opts: {
    text?: string;
    toolCalls?: ToolCall[];
    usage?: Usage;
    raw?: unknown;
    reasoningContent?: string;
    reasoningState?: unknown;
    thinkingArtifact?: ThinkingArtifact | null;
    citations?: Citation[];
    extra?: Record<string, unknown>;
    stopReason?: StopReason | null;
    streamEventCount?: number | null;
  } = {}) {
    this.text = opts.text ?? "";
    this.toolCalls = opts.toolCalls ?? [];
    this.usage = opts.usage ?? new Usage();
    this.raw = opts.raw ?? null;
    this.reasoningContent = opts.reasoningContent ?? "";
    this.reasoningState = opts.reasoningState ?? null;
    this.thinkingArtifact = opts.thinkingArtifact ?? null;
    this.citations = opts.citations ?? [];
    this.extra = opts.extra ?? {};
    this.stopReason = opts.stopReason ?? null;
    this.streamEventCount = opts.streamEventCount ?? null;
  }

  get hasToolCalls(): boolean {
    return this.toolCalls.length > 0;
  }
}

// ------------------------------------------------------------------
// 工具执行结果（data 层）
// ------------------------------------------------------------------

/**
 * data 层工具结果的状态码。
 *
 * data 层不出异常：工具执行失败、命令被拒、bash 非零退出、MCP 返回错误、
 * hook 拒绝都以"结果"的形式回传给模型，用这里的码区分原因。
 * 需要 throw 的失败（配置缺失、审批挂起等）走 `src/lib/errors.ts` 的
 * `SystemError`；两层边界的判定标准见该模块头注释。
 */
export enum ToolErrorCode {
  /** 工具参数校验失败；`metadata` 带 `toolName` / `field`。与 throw 层同码同值。 */
  ToolArgInvalid = ErrorCode.ToolArgInvalid,
  /** 命令在真正执行前被审批或权限策略拒绝。 */
  CommandDenied = "COMMAND_DENIED",
  /** hook 返回 deny，或 fail-closed 的 hook 自己失败导致调用被拒。 */
  HookDenied = "HOOK_DENIED",
  /** bash 以非零退出码结束；stdout/stderr 仍原样留在 message 里。 */
  BashNonZeroExit = "BASH_NONZERO_EXIT",
  /** 补丁解析失败；`metadata` 带 `kind` / `lineNumber`。与 throw 层同码同值。 */
  PatchParse = ErrorCode.PatchParse,
  /** 补丁应用失败；部分文件可能已写入，partial 摘要留在 `metadata` 里。 */
  PatchApply = ErrorCode.PatchApply,
  /** 写入前发现文件版本已变化；`metadata` 带 `path` / `expectedVersion` / `actualVersion`。 */
  FileVersionConflict = ErrorCode.FileVersionConflict,
  /** MCP 工具返回了 `CallToolResult.isError`。 */
  McpFailure = "MCP_FAILURE",
  /** 找不到该工具的执行器（工具已注册但当前宿主未提供实现）。 */
  NoExecutor = "NO_EXECUTOR",
  /** 未归类的失败。新增失败原因时应先在这里加码，而不是塞进 message 文案。 */
  Unknown = "UNKNOWN",
}

/** 成功态初始化参数。 */
export interface ToolSuccessInit {
  status: "success";
  /** 回传给模型的内容；永不以 `Error: ` 开头。 */
  message: string;
  metadata?: Record<string, unknown>;
}

/** 失败态初始化参数。 */
export interface ToolErrorInit {
  status: "error";
  /** 回传给模型的错误说明；永不以 `Error: ` 开头。 */
  message: string;
  /** 失败原因；必填，迫使每个失败点归类。 */
  code: ToolErrorCode;
  /** 原始错误对象，供日志与调试读取；不参与序列化。 */
  cause?: unknown;
  metadata?: Record<string, unknown>;
}

export type ToolResultInit = ToolSuccessInit | ToolErrorInit;

export type ToolResultStatus = ToolResultInit["status"];

/**
 * 一次工具调用的结果：成功与失败由同一个类承载。
 *
 * 五个字段的语义：
 * - `status`：是否成功，**唯一**的判定依据；
 * - `message`：回传给模型的内容（失败时是错误说明），不带 `Error: ` 前缀；
 * - `code`：失败原因，成功时为 `null`；
 * - `cause`：原始错误，仅供日志与调试；
 * - `metadata`：结构化载荷（`bashMutation` 回滚信息、`_contentBlocks`
 *   多模态块、patch delta 等），不进模型可见文案。
 *
 * 三条不变量：
 * 1. `message` 永不以 `Error: ` 开头 —— 前缀只在日志条目工厂里加一次；
 * 2. 任何地方都不得用 `message` 的前缀反推 `status`；
 * 3. 投影到 provider 时按 `status` 判定，只有失败才发 `is_error`。
 *
 * 结构化载荷一律进 `metadata`（与 `bashMutation`、`_contentBlocks` 同一容器），
 * 本类**没有子类**：失败类别由 `code` 表达，细节由 `metadata` 表达。
 */
export class ToolResult {
  readonly status: ToolResultStatus;
  readonly message: string;
  readonly code: ToolErrorCode | null;
  readonly cause?: unknown;
  readonly metadata: Record<string, unknown>;

  constructor(init: ToolResultInit) {
    this.status = init.status;
    this.message = init.message;
    this.metadata = init.metadata ?? {};
    if (init.status === "error") {
      this.code = init.code;
      if (init.cause !== undefined) this.cause = init.cause;
    } else {
      this.code = null;
    }
  }

  /** 成功结果。 */
  static success(message: string, opts: { metadata?: Record<string, unknown> } = {}): ToolResult {
    return new ToolResult({ status: "success", message, ...opts });
  }

  /** 失败结果；`code` 必填，避免"未分类失败"扩散。 */
  static error(
    code: ToolErrorCode,
    message: string,
    opts: { cause?: unknown; metadata?: Record<string, unknown> } = {},
  ): ToolResult {
    return new ToolResult({ status: "error", message, code, ...opts });
  }

  /** 把执行器的任意返回值归一化成本类实例；字符串按成功结果处理。 */
  static from(value: unknown): ToolResult {
    if (value instanceof ToolResult) return value;
    return new ToolResult({
      status: "success",
      message: typeof value === "string" ? value : String(value),
    });
  }

  /** TUI / 日志回退展示用的文本。 */
  toString(): string {
    return this.message;
  }
}

// ------------------------------------------------------------------
// 中断流式传输的部分 JSON 恢复
// ------------------------------------------------------------------
