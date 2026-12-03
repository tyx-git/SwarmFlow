// 评测用的临时工作区：每次运行在 .tmp/eval/<suite>/<uuid> 下建一个独立目录，
// 保证工具执行的副作用不串场，也不污染仓库。读写都很小，用同步接口即可，
// 这样 beforeAll/afterAll 里可以直接调用，不用到处 await。
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export function evalTmpRoot(): string {
  return path.join(process.cwd(), ".tmp", "eval");
}

export function createWorkspace(suite: string): string {
  const root = path.join(evalTmpRoot(), suite, randomUUID());
  mkdirSync(root, { recursive: true });
  return root;
}

export function removeWorkspace(root: string): void {
  // Windows 上后台子进程可能还握着目录句柄，rmSync 会短暂报 EPERM，重试几次即可回收。
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export const FIXTURE_A_TXT = "line one\nline two\nline three\n";
export const FIXTURE_B_TXT = "alpha\nbeta\n";
// 单行 6000 字符，超过默认 max_line_chars(5000)，用于验证「内容被截断」的提示路径。
export const FIXTURE_LONG_LINE_TXT = `${"x".repeat(6000)}\ntail line\n`;
export const FIXTURE_EMPTY_TXT = "";
// 含 NUL 字节，模拟被误当文本读取的二进制文件。
export const FIXTURE_BINARY = Buffer.from([0x4d, 0x5a, 0x00, 0x03, 0x00, 0x00, 0x41, 0x42]);
// 1x1 透明 PNG：用于验证图片在非多模态会话里的报错路径。
export const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
// 最小 PDF 头：只要扩展名与内容都在，就应走「文档投影未实现」而不是「二进制不支持」。
export const FIXTURE_PDF = Buffer.from("%PDF-1.4\n%%EOF\n", "utf8");

// 工具评测的固定输入：a.txt 三行、b.txt 两行、long.txt 两行（首行超长）、
// empty.txt 空文件、bin.dat 二进制、img.png 图片、doc.pdf 文档、sub/nested.txt 子目录文件。
// 断言里引用的行号与内容都来自这里。
export function seedFixtureFiles(root: string): void {
  writeFileSync(path.join(root, "a.txt"), FIXTURE_A_TXT, "utf8");
  writeFileSync(path.join(root, "b.txt"), FIXTURE_B_TXT, "utf8");
  writeFileSync(path.join(root, "long.txt"), FIXTURE_LONG_LINE_TXT, "utf8");
  writeFileSync(path.join(root, "empty.txt"), FIXTURE_EMPTY_TXT, "utf8");
  writeFileSync(path.join(root, "bin.dat"), FIXTURE_BINARY);
  writeFileSync(path.join(root, "img.png"), FIXTURE_PNG);
  writeFileSync(path.join(root, "doc.pdf"), FIXTURE_PDF);
  mkdirSync(path.join(root, "sub"), { recursive: true });
  writeFileSync(path.join(root, "sub", "nested.txt"), "nested one\nnested two\n", "utf8");
}

export function fixtureExists(root: string, name: string): boolean {
  return existsSync(path.join(root, name));
}

// 文件不存在时返回 null：任务期望里用 null 表示「这个文件必须消失」（例如改名、删除）。
export function readWorkspaceFile(root: string, name: string): string | null {
  const target = path.join(root, name);
  return existsSync(target) ? readFileSync(target, "utf8") : null;
}
