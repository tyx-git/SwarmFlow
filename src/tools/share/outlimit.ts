/**
 * 工具输出的截断策略（共享模块）。
 *
 * - truncateMiddle：大输出的对称头+尾截断，适合命令/页面输出——
 *   两端通常都携带信息（顶部错误、底部退出摘要）。
 * - truncateLine：单行输出截断，供 read_file 等按行渲染的工具使用。
 *
 * 截断点会避开 UTF-16 代理对，避免产生孤立代理项。
 */

const MIDDLE_MARKER = (omitted: number): string =>
  `\n\n... [truncated ${omitted.toLocaleString()} chars] ...\n\n`;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** 返回安全的前缀长度：不会停在代理对中间。 */
function safePrefixEnd(text: string, length: number): number {
  const end = Math.max(0, Math.min(length, text.length));
  if (end === 0) return 0;
  return isHighSurrogate(text.charCodeAt(end - 1)) ? end - 1 : end;
}

/** 返回安全的后缀起点：不会从代理对中间开始。 */
function safeSuffixStart(text: string, length: number): number {
  const start = Math.max(0, text.length - Math.max(0, length));
  if (start <= 0 || start >= text.length) return Math.max(0, start);
  return isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))
    ? start + 1
    : start;
}

/**
 * 对称截断文本：保留头尾各 `limit / 2` 个正文字符，中间用标记代替。
 * `limit` 只约束保留的正文长度，标记本身另计；文本不超过 `limit` 时原样返回。
 * 当上限小到放不下标记时，退化为直接硬截断（结果不超过 `limit`）。
 */
export function truncateMiddle(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;

  const half = Math.floor(limit / 2);
  const headEnd = safePrefixEnd(text, half);
  const tailStart = safeSuffixStart(text, half);
  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const omitted = text.length - head.length - tail.length;
  const marker = MIDDLE_MARKER(omitted);

  if (marker.length >= limit) {
    return text.slice(0, safePrefixEnd(text, limit));
  }
  return head + marker + tail;
}

/**
 * 截断单行：超出 `maxChars` 时截断并追加说明，结果长度 = maxChars + 标记。
 * 由 read_file 使用，防止失控的压缩行超出预算。
 */
export function truncateLine(line: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (line.length <= maxChars) return line;
  return `${line.slice(0, safePrefixEnd(line, maxChars))}—(line truncated at ${maxChars} chars)`;
}
