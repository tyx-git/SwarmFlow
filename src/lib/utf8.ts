/** 将文本截断到不超过 maxBytes（UTF-8），并附加截断标记。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  const marker = "\n\n[truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return truncateUtf8Plain(text, maxBytes);
  }

  return truncateUtf8Plain(text, maxBytes - markerBytes) + marker;
}

/** 纯截断，不附加标记；按 Unicode code point 切分，避免拆坏代理对。 */
export function truncateUtf8Plain(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(chars.slice(0, mid).join(""), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return chars.slice(0, low).join("");
}

