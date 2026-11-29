// 行号前缀：纯函数、无模块级状态，可在多次并发调用间复用。
// 输出形如 `12| const answer = 42;`；宽度按一次输出的最后一行行号右对齐。

export function formatNumberedLine(lineNumber: number, text: string, width: number): string {
  return `${String(lineNumber).padStart(width)}| ${text}`;
}

// 为一段连续行加行号；宽度按最后一行行号计算，入参不被修改。
export function addLineNumbers(lines: readonly string[], startLine: number): string[] {
  if (lines.length === 0) return [];
  const width = String(startLine + lines.length - 1).length;
  return lines.map((text, index) => formatNumberedLine(startLine + index, text, width));
}
