// 行切分与流式文件行窗口读取。
 
// read_file 只需要一个行窗口（start/end、tail 或前 1000 行），但还必须知道
// 总行数用于头部与翻页提示。这里用 readline 逐行消费文件：
// - 选中行最多 maxLines 条，tail 使用同大小的环形缓冲；
// - 总行数边读边计数，不把整个文件或全部行数组留在内存里；
// - 行尾 \r\n 由 readline 统一处理，语义与 splitDisplayLines 一致。
 
// 不用于图片或投影文档；投影文档已经是内存中的文本，走 FromText 入口复用
// 同一套窗口选择逻辑。

import { createReadStream, type Stats } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { createInterface } from "node:readline";

import {
  FILE_CONTENT_MAX_BYTES,
  READ_LINE_CHARS_CEILING,
  READ_LINE_CHARS_FLOOR,
  READ_MAX_CHARS,
  READ_MAX_IMAGE_SIZE,
  READ_MAX_LINES,
  READ_MAX_LINE_CHARS,
} from "../env.js";
import { appError, err, ok, type AppError } from "../error/base.js";
import type { ToolContext, ToolDefinition, ToolOutcome } from "./base.js";
import { addLineNumbers } from "./linenum.js";
import { resolveToolPath, toDisplayPath } from "./scoping.js";

// 把一段文本切成展示行。
 
// 终端渲染器把 \r 当作换行：CRLF 文本按 "\n" 切开后，每行尾部残留的 \r
// 会在该行之后多渲染出一条空行。这里按行尾约定切分并丢弃行尾 CR；
// 真正的空行（连续换行）保留为空串元素，绝不过滤——空行是内容的一部分。
export function splitDisplayLines(text: string): string[] {
  return text.split(/\r?\n/);
}

// 已经按 LF 切好的行：只去掉行尾残留的 CR。 
export function stripDisplayLineCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

export interface LineWindowOptions {
  // 起始行，从 1 开始。默认 1。 
  startLine?: number;
  // 结束行（含）；undefined 或 -1 表示读到 EOF。 
  endLine?: number;
  // 尾部窗口；优先于 start/end。 
  tailLines?: number;
  // 单次调用的熔断上限；选中行数不会超过它。 
  maxLines: number;
}

export interface LineWindowResult {
  totalLines: number;
  start: number;
  end: number;
  lines: string[];
  // 请求的范围在 maxLines 处被截断。 
  lineCapApplied: boolean;
  // tailLines 被 maxLines 截断，且文件行数超过 maxLines。 
  tailCapped: boolean;
}

export class LineWindowError extends Error {}

async function* readFileLines(filePath: string): AsyncGenerator<string> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) yield line;
  } finally {
    reader.close();
    stream.destroy();
  }
}

async function* arrayLines(lines: readonly string[]): AsyncGenerator<string> {
  for (const line of lines) yield line;
}

async function selectLineWindow(
  source: AsyncIterable<string>,
  options: LineWindowOptions,
): Promise<LineWindowResult> {
  const maxLines = Math.max(1, options.maxLines);
  const tailRequested = options.tailLines != null ? Math.max(1, options.tailLines) : undefined;
  const start = options.startLine ?? 1;
  const endArg = options.endLine == null || options.endLine === -1 ? Number.POSITIVE_INFINITY : options.endLine;

  if (tailRequested == null) {
    if (start < 1) throw new LineWindowError(`start_line must be >= 1, got ${start}.`);
    if (endArg !== Number.POSITIVE_INFINITY && endArg < start) {
      throw new LineWindowError(`end_line (${endArg}) < start_line (${start}).`);
    }
  }

  const tailCount = tailRequested != null ? Math.min(tailRequested, maxLines) : 0;
  const collectEnd = tailRequested == null
    ? (endArg === Number.POSITIVE_INFINITY ? start + maxLines - 1 : Math.min(endArg, start + maxLines - 1))
    : 0;

  const tailBuffer: string[] = [];
  const selected: string[] = [];
  let total = 0;

  for await (const line of source) {
    total += 1;
    if (tailRequested != null) {
      tailBuffer.push(line);
      if (tailBuffer.length > tailCount) tailBuffer.shift();
    } else if (total >= start && total <= collectEnd) {
      selected.push(line);
    }
  }

  // 空文件保持 read_file 原有语义：仍以第 1 行作为可读位置。
  if (total === 0) total = 1;

  if (tailRequested != null) {
    return {
      totalLines: total,
      start: tailBuffer.length === 0 ? 1 : Math.max(1, total - tailBuffer.length + 1),
      end: total,
      lines: tailBuffer,
      lineCapApplied: false,
      tailCapped: tailRequested > maxLines && total > maxLines,
    };
  }

  if (start > total) {
    throw new LineWindowError(`start_line ${start} exceeds total lines (${total}).`);
  }
  const actualEnd = endArg === Number.POSITIVE_INFINITY ? total : Math.min(endArg, total);
  const lineCapApplied = actualEnd - start + 1 > maxLines;
  const end = lineCapApplied ? start + maxLines - 1 : actualEnd;
  return {
    totalLines: total,
    start,
    end,
    lines: selected.slice(0, end - start + 1),
    lineCapApplied,
    tailCapped: false,
  };
}

export async function readLineWindowFromFile(
  filePath: string,
  options: LineWindowOptions,
): Promise<LineWindowResult> {
  return selectLineWindow(readFileLines(filePath), options);
}

export async function readLineWindowFromText(
  text: string,
  options: LineWindowOptions,
): Promise<LineWindowResult> {
  const lines = splitDisplayLines(text);
  // 与 readline 对齐：末尾换行不产生额外空行，但真实的末尾空行会保留。
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return selectLineWindow(arrayLines(lines), options);
}

// ------------------------------------------------------------------
// read_file 工具层：参数校验、路径/图片/二进制判断、行号与截断提示。
// 所有状态都在 executeReadFile 内创建；不写临时文件、不改进程状态，
// 因此可以被多处并发调用。
// ------------------------------------------------------------------

const READ_FILE_ALLOWED_INPUT = new Set([
  "path",
  "start_line",
  "end_line",
  "limit",
  "max_line_chars",
  "tail_lines",
]);

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const DOCUMENT_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt"]);

// 二进制嗅探只看文件头，避免把大文件整个读进来。
const HEAD_SNIFF_BYTES = 4096;

export interface ReadFileInput {
  path: string;
  start_line?: number;
  end_line?: number;
  limit?: number;
  max_line_chars?: number;
  tail_lines?: number;
}

class ReadFileInputError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

function parsePositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ReadFileInputError(field, `${field} must be an integer >= 1, got ${String(value)}.`);
  }
  return value;
}

function parseEndLine(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || (value < 1 && value !== -1)) {
    throw new ReadFileInputError(
      "end_line",
      `end_line must be -1 (read to EOF) or an integer >= 1, got ${String(value)}.`,
    );
  }
  return value;
}

interface ResolvedReadInput {
  startLine: number;
  endLine?: number;
  tailLines?: number;
  maxLineChars: number;
}

function resolveReadInput(input: ReadFileInput): ResolvedReadInput {
  if (typeof input.path !== "string" || input.path.length === 0) {
    throw new ReadFileInputError("path", "path must be a non-empty string.");
  }
  for (const key of Object.keys(input)) {
    if (READ_FILE_ALLOWED_INPUT.has(key)) continue;
    if (key === "offset") {
      throw new ReadFileInputError("offset", 'Unsupported argument "offset"; use start_line instead.');
    }
    throw new ReadFileInputError(key, `Unsupported argument "${key}".`);
  }

  const startLine = parsePositiveInteger(input.start_line, "start_line") ?? 1;
  const explicitEnd = parseEndLine(input.end_line);
  const limit = parsePositiveInteger(input.limit, "limit");
  const tailLines = parsePositiveInteger(input.tail_lines, "tail_lines");
  // limit 只在 end_line 缺失时折算成结束行；end_line 优先（与参考实现一致）。
  const endLine = explicitEnd ?? (limit === undefined ? undefined : startLine + limit - 1);
  const rawMaxLineChars = parsePositiveInteger(input.max_line_chars, "max_line_chars") ?? READ_MAX_LINE_CHARS;
  const maxLineChars = Math.max(
    READ_LINE_CHARS_FLOOR,
    Math.min(rawMaxLineChars, READ_LINE_CHARS_CEILING),
  );

  return { startLine, endLine, tailLines, maxLineChars };
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isErrnoException(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === code
  );
}

function ioError(filePath: string, cause: unknown): AppError {
  return appError("READ_FILE_IO_ERROR", `Failed to read ${filePath}: ${describeCause(cause)}.`, cause);
}

async function readHead(filePath: string, length: number): Promise<Buffer> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function containsNulByte(buffer: Buffer): boolean {
  for (const byte of buffer) {
    if (byte === 0) return true;
  }
  return false;
}

function formatCount(value: number): string {
  return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export async function executeReadFile(
  input: ReadFileInput,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  let resolved: ResolvedReadInput;
  try {
    resolved = resolveReadInput(input);
  } catch (cause) {
    if (cause instanceof ReadFileInputError) {
      return err(appError("READ_FILE_INVALID_ARGUMENT", cause.message, cause));
    }
    throw cause;
  }

  const filePath = resolveToolPath(input.path, ctx.workspaceRoot);

  let stats: Stats;
  try {
    stats = await stat(filePath);
  } catch (cause) {
    if (isErrnoException(cause, "ENOENT")) {
      return err(appError("READ_FILE_NOT_FOUND", `File not found: ${filePath}.`, cause));
    }
    return err(ioError(filePath, cause));
  }
  if (!stats.isFile()) {
    return err(appError("READ_FILE_NOT_A_FILE", `Not a file: ${filePath}.`));
  }

  const displayPath = toDisplayPath(filePath, ctx.workspaceRoot);
  const baseMeta = {
    path: filePath,
    displayPath,
    sizeBytes: stats.size,
    mtimeMs: Math.floor(stats.mtimeMs),
  };
  const extension = extname(filePath).toLowerCase();

  const mediaType = IMAGE_MEDIA_TYPES[extension];
  if (mediaType) {
    if (stats.size > READ_MAX_IMAGE_SIZE) {
      return err(
        appError(
          "READ_FILE_IMAGE_TOO_LARGE",
          `Image too large: ${filePath} is ${stats.size} bytes; the limit is ${READ_MAX_IMAGE_SIZE}.`,
        ),
      );
    }
    if (ctx.supportsMultimodal === false) {
      return err(
        appError(
          "READ_FILE_IMAGE_NEEDS_MULTIMODAL",
          `Cannot return image ${filePath}: the current model does not support multimodal input.`,
        ),
      );
    }
    let data: string;
    try {
      data = (await readFile(filePath)).toString("base64");
    } catch (cause) {
      return err(ioError(filePath, cause));
    }
    const text = `[Image: ${displayPath} (${mediaType}, ${stats.size} bytes)]`;
    return ok({
      content: [
        { type: "text", text },
        { type: "image", mediaType, data },
      ],
      meta: baseMeta,
    });
  }

  if (DOCUMENT_EXTENSIONS.has(extension)) {
    return err(
      appError(
        "READ_FILE_DOCUMENT_UNSUPPORTED",
        `Document projection is not implemented yet: ${filePath}. Currently supported: text files and images.`,
      ),
    );
  }

  if (stats.size > FILE_CONTENT_MAX_BYTES) {
    return err(
      appError(
        "READ_FILE_TOO_LARGE",
        `File too large: ${filePath} is ${stats.size} bytes; the limit is ${FILE_CONTENT_MAX_BYTES}.`,
      ),
    );
  }

  if (stats.size > 0) {
    let head: Buffer;
    try {
      head = await readHead(filePath, HEAD_SNIFF_BYTES);
    } catch (cause) {
      return err(ioError(filePath, cause));
    }
    if (containsNulByte(head)) {
      return err(appError("READ_FILE_BINARY_UNSUPPORTED", `Binary file not supported: ${filePath}.`));
    }
  }

  const windowOptions: LineWindowOptions = {
    startLine: resolved.startLine,
    endLine: resolved.endLine,
    tailLines: resolved.tailLines,
    maxLines: READ_MAX_LINES,
  };

  let window: LineWindowResult;
  try {
    window = await readLineWindowFromFile(filePath, windowOptions);
  } catch (cause) {
    if (cause instanceof LineWindowError) {
      return err(appError("READ_FILE_WINDOW_INVALID", cause.message, cause));
    }
    return err(ioError(filePath, cause));
  }

  // 1. 单行截断（加行号之前）：记录被截断的行号与原始长度，供提示使用。
  const truncatedLineNumbers: number[] = [];
  let maxTruncatedLength = 0;
  const trimmedLines = window.lines.map((line, index) => {
    if (line.length <= resolved.maxLineChars) return line;
    truncatedLineNumbers.push(window.start + index);
    maxTruncatedLength = Math.max(maxTruncatedLength, line.length);
    return `${line.slice(0, resolved.maxLineChars)}—(line truncated at ${resolved.maxLineChars} chars)`;
  });

  // 2. 加行号：宽度按本次窗口的最后一行行号计算。
  const numberedLines = addLineNumbers(trimmedLines, window.start);

  // 3. 160,000 字符预算：按编号后的正文行计数（行内容 + 换行）。
  //    首行即使略超预算也保留，保证每次调用至少有内容可返回。
  const body: string[] = [];
  let budget = READ_MAX_CHARS;
  let budgetCutLine: number | null = null;
  for (const line of numberedLines) {
    const cost = line.length + 1;
    if (cost > budget && body.length > 0) {
      budgetCutLine = window.start + body.length;
      break;
    }
    body.push(line);
    budget -= cost;
  }

  const lastReturned = body.length > 0 ? window.start + body.length - 1 : window.end;
  const header = `[File: ${displayPath} | Lines ${window.start}-${lastReturned} of ${window.totalLines} | mtime_ms=${Math.floor(stats.mtimeMs)} | size_bytes=${stats.size}]`;
  const notices: string[] = [];
  const unread = window.totalLines - lastReturned;

  if (budgetCutLine !== null) {
    notices.push(
      `IMPORTANT: output stopped at the ${formatCount(READ_MAX_CHARS)}-character budget after line ${budgetCutLine - 1} ` +
        `(lines ${budgetCutLine}-${window.totalLines} unread). If you need the rest, call read_file again with start_line=${budgetCutLine}.`,
    );
  } else if (window.lineCapApplied && unread > 0) {
    notices.push(
      `IMPORTANT: read_file returned only lines ${window.start}-${lastReturned} of ${window.totalLines} ` +
        `(${unread} lines unread). If you need the rest, call read_file again with start_line=${lastReturned + 1}.`,
    );
  }

  if (window.tailCapped) {
    notices.push(
      `IMPORTANT: only the latest ${window.lines.length} lines were returned ` +
        `(tail_lines=${resolved.tailLines} exceeds the ${READ_MAX_LINES}-line limit). ` +
        `To read earlier content use start_line; otherwise use tail_lines<=${READ_MAX_LINES}.`,
    );
  }

  if (truncatedLineNumbers.length > 0) {
    const needed = Math.min(maxTruncatedLength, READ_LINE_CHARS_CEILING);
    const first = truncatedLineNumbers[0];
    if (truncatedLineNumbers.length === 1) {
      notices.push(
        `IMPORTANT: line ${first} was truncated at ${resolved.maxLineChars} chars. ` +
          `To read that line in full, re-request with max_line_chars=${needed}.`,
      );
    } else {
      notices.push(
        `IMPORTANT: ${truncatedLineNumbers.length} lines were truncated at ${resolved.maxLineChars} chars ` +
          `(first at line ${first}). To read them in full, re-request with max_line_chars=${needed}.`,
      );
    }
  }

  const parts: string[] = [header];
  if (body.length > 0) parts.push("", ...body);
  if (notices.length > 0) parts.push("", ...notices);

  return ok({
    content: [{ type: "text", text: parts.join("\n") }],
    meta: {
      ...baseMeta,
      totalLines: window.totalLines,
      startLine: window.start,
      endLine: lastReturned,
      truncated: notices.length > 0,
    },
  });
}

export const READ_FILE_TOOL: ToolDefinition<ReadFileInput> = {
  name: "read_file",
  description:
    "Read a text file by line window (max 50 MB). Each call returns at most 2000 lines and " +
    "160,000 characters; lines longer than 5000 chars are truncated unless max_line_chars is " +
    "raised. Ranges are inclusive; end_line=-1 reads to EOF. Use tail_lines for the newest N " +
    "lines. Every returned line is prefixed with its line number (e.g. `12| ...`); the first " +
    "line shows the file path and line range. Image files " +
    "(max 20 MB) are returned as image content blocks. PDF/DOCX/XLSX projection is not implemented " +
    "yet.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string", description: "File path, absolute or relative to the workspace root." },
      start_line: {
        type: "integer",
        minimum: 1,
        description: "First line to read (1-based). Defaults to 1.",
      },
      end_line: {
        type: "integer",
        description: "Last line to read (inclusive). -1 reads to EOF. Prefer start_line + limit for paging.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        description: "Number of lines to read starting at start_line. Ignored when end_line is provided.",
      },
      max_line_chars: {
        type: "integer",
        minimum: 1,
        description: "Per-line character cap; defaults to 5000 and is clamped to at least 80.",
      },
      tail_lines: {
        type: "integer",
        minimum: 1,
        maximum: READ_MAX_LINES,
        description: "Return the newest N lines; overrides start_line/end_line/limit.",
      },
    },
  },
  execute: executeReadFile,
};
