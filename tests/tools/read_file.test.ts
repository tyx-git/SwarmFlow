import { randomUUID } from "node:crypto";
import { mkdir, rm, truncate, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FILE_CONTENT_MAX_BYTES,
  READ_MAX_CHARS,
  READ_MAX_IMAGE_SIZE,
} from "../../src/env.js";
import { ReadFile } from "../../src/tools/regtools.js";
import {
  executeReadFile,
  type ReadFileInput,
} from "../../src/tools/read_file.js";
import { isToolsSuccess, type ToolsResult } from "../../src/error/base.js";
import type { ToolOutcome, ToolResult } from "../../src/tools/share/types.js";
import { DataCode } from "../../src/error/base.js";

const BASE_DIR = join(process.cwd(), ".tmp", "tests", "read-file");
const createdDirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = join(BASE_DIR, randomUUID());
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function makeFile(dir: string, name: string, content: string | Buffer): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, content);
  return filePath;
}

function resultOf(outcome: ToolOutcome): ToolResult {
  if (!isToolsSuccess<ToolResult>(outcome)) {
    throw new Error(`expected success, got ${outcome.code}: ${outcome.message}`);
  }
  return outcome.message;
}

function textOf(outcome: ToolOutcome): string {
  return resultOf(outcome).content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function errorOf(outcome: ToolOutcome): ToolsResult<string> {
  if (isToolsSuccess(outcome)) throw new Error("expected failure, got success");
  return outcome;
}

function makeLines(count: number, prefix = "line "): string {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`).join("\n");
}

// 1×1 透明 PNG，用于图片分支断言。
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

afterEach(async () => {
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("read_file: text windows", () => {
  it("reads a small file fully and shows the line range", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "small.txt", "alpha\nbeta\ngamma\n");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 1-3 of 3 | ");
    expect(text).toContain("1| alpha");
    expect(text).toContain("3| gamma");
    expect(text).not.toContain("IMPORTANT:");
  });

  it("honors start_line and end_line inclusively", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "lines.txt", makeLines(5));
    const text = textOf(await executeReadFile({ path: filePath, start_line: 2, end_line: 3 }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 2-3 of 5 | ");
    expect(text).toContain("2| line 2");
    expect(text).toContain("3| line 3");
    expect(text).not.toContain("4| line 4");
  });

  it("reads to EOF with end_line=-1", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "eof.txt", makeLines(5));
    const text = textOf(await executeReadFile({ path: filePath, end_line: -1 }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 1-5 of 5 | ");
  });

  it("treats limit as a line count when end_line is missing", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "limit.txt", makeLines(10));
    const text = textOf(await executeReadFile({ path: filePath, start_line: 2, limit: 3 }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 2-4 of 10 | ");
    expect(text).toContain("4| line 4");
    expect(text).not.toContain("5| line 5");
  });

  it("ignores limit when end_line is provided", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "limit-ignored.txt", makeLines(10));
    const text = textOf(await executeReadFile({ path: filePath, end_line: 3, limit: 100 }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 1-3 of 10 | ");
  });

  it("returns the newest lines with tail_lines", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "tail.txt", makeLines(5));
    const text = textOf(await executeReadFile({ path: filePath, tail_lines: 2 }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 4-5 of 5 | ");
    expect(text).toContain("4| line 4");
    expect(text).toContain("5| line 5");
  });

  it("returns an empty file as line 1 of 1 without body", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "empty.txt", "");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 1-1 of 1 | ");
    expect(text.split("\n")).toHaveLength(1);
  });

  it("strips carriage returns from CRLF files", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "crlf.txt", "a\r\nb\r\n");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).not.toContain("\r");
    expect(text).toContain("1| a");
    expect(text).toContain("2| b");
  });
});

describe("read_file: header path", () => {
  it("shows the workspace-relative path on the first line", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "small.txt", "alpha\nbeta\n");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    const firstLine = text.split("\n")[0] ?? "";
    expect(firstLine).toContain(`[File: ${relative(dir, filePath)} | Lines 1-2 of 2 |`);
  });

  it("accepts relative paths and both separator styles", async () => {
    const dir = await makeDir();
    await mkdir(join(dir, "nested"), { recursive: true });
    const filePath = join(dir, "nested", "rel.txt");
    await writeFile(filePath, "one\ntwo\n");
    const inputs = ["nested/rel.txt", "nested\\rel.txt", join("nested", "rel.txt")];
    const texts = await Promise.all(
      inputs.map((path) => executeReadFile({ path }, { workspaceRoot: dir }).then(textOf)),
    );
    const expectedHeader = `[File: ${relative(dir, filePath)} | Lines 1-2 of 2 |`;
    for (const text of texts) {
      expect(text.split("\n")[0]).toContain(expectedHeader);
      expect(text).toContain("1| one");
    }
  });

  it("shows an absolute path for files outside the workspace", async () => {
    const workspace = await makeDir();
    const outside = await makeDir();
    const filePath = await makeFile(outside, "outside.txt", "x\n");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: workspace }));
    expect(text.split("\n")[0]).toContain(`[File: ${resolve(filePath)} | Lines 1-1 of 1 |`);
  });

  it("uses the display path in image text blocks", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "one.png", ONE_PIXEL_PNG);
    const outcome = await executeReadFile({ path: filePath }, { workspaceRoot: dir });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const textBlock = resultOf(outcome).content[0];
    expect(textBlock.type).toBe("text");
    if (textBlock.type !== "text") return;
    expect(textBlock.text).toContain(`[Image: ${relative(dir, filePath)}`);
  });
});

describe("read_file: truncation notices", () => {
  it("emphasizes the unread remainder when the line cap is hit", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "long.txt", makeLines(3000));
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 1-2000 of 3000 | ");
    expect(text).toContain("2000| line 2000");
    expect(text).toContain(
      "IMPORTANT: read_file returned only lines 1-2000 of 3000 (1000 lines unread). " +
        "If you need the rest, call read_file again with start_line=2001.",
    );
  });

  it("reports tail truncation when tail_lines exceeds the cap", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "tail-cap.txt", makeLines(2500));
    const text = textOf(await executeReadFile({ path: filePath, tail_lines: 3000 }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 501-2500 of 2500 | ");
    expect(text).toContain("IMPORTANT: only the latest 2000 lines were returned");
    expect(text).toContain("tail_lines<=2000");
  });

  it("truncates an over-long single line and suggests max_line_chars", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "one-long.txt", `a\n${"x".repeat(6000)}\nb\n`);
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("—(line truncated at 5000 chars)");
    expect(text).toContain("IMPORTANT: line 2 was truncated at 5000 chars");
    expect(text).toContain("max_line_chars=6000");
  });

  it("keeps a 6000-char line intact when max_line_chars is raised", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "full-long.txt", `a\n${"x".repeat(6000)}\n`);
    const text = textOf(await executeReadFile({ path: filePath, max_line_chars: 6000 }, { workspaceRoot: dir }));
    expect(text).not.toContain("—(line truncated");
  });

  it("clamps max_line_chars below the floor to 80", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "clamped.txt", `${"y".repeat(100)}\n`);
    const text = textOf(await executeReadFile({ path: filePath, max_line_chars: 10 }, { workspaceRoot: dir }));
    expect(text).toContain("—(line truncated at 80 chars)");
    expect(text).toContain("max_line_chars=100");
  });

  it("stops at the 160,000-character budget and points at the next start_line", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "budget.txt", Array.from({ length: 1800 }, () => "x".repeat(100)).join("\n"));
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("| Lines 1-1495 of 1800 | ");
    expect(text).toContain(`1495| ${"x".repeat(100)}`);
    expect(text).not.toContain("1496| ");
    expect(text).toContain(
      "IMPORTANT: output stopped at the 160,000-character budget after line 1495 " +
        "(lines 1496-1800 unread). If you need the rest, call read_file again with start_line=1496.",
    );
    const body = text.split("\n\n")[1] ?? "";
    expect(body.length).toBeLessThanOrEqual(READ_MAX_CHARS);
  });
});

describe("read_file: error model", () => {
  it("returns ReadFileNotFound for missing paths", async () => {
    const dir = await makeDir();
    const error = errorOf(await executeReadFile({ path: join(dir, "missing.txt") }, { workspaceRoot: dir }));
    expect(error.code).toBe(DataCode.ReadFileNotFound);
    expect(error.message).toContain("File not found");
  });

  it("returns ReadFileNotAFile for directories", async () => {
    const dir = await makeDir();
    const error = errorOf(await executeReadFile({ path: dir }, { workspaceRoot: dir }));
    expect(error.code).toBe(DataCode.ReadFileNotAFile);
  });

  it("returns ReadFileTooLarge for oversized text files", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "big.txt", "x");
    await truncate(filePath, FILE_CONTENT_MAX_BYTES + 1);
    const error = errorOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(error.code).toBe(DataCode.ReadFileTooLarge);
  });

  it("returns ReadFileImageTooLarge for oversized images", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "big.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await truncate(filePath, READ_MAX_IMAGE_SIZE + 1);
    const error = errorOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(error.code).toBe(DataCode.ReadFileImageTooLarge);
  });

  it("returns ReadFileDocumentUnsupported for document extensions", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "doc.pdf", "x");
    const error = errorOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(error.code).toBe(DataCode.ReadFileDocumentUnsupported);
  });

  it("returns ReadFileBinaryUnsupported for NUL bytes", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "data.bin", Buffer.from([0, 1, 2, 3]));
    const error = errorOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(error.code).toBe(DataCode.ReadFileBinaryUnsupported);
  });
});

describe("read_file: images", () => {

  it("returns a text block plus an image block", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "one.png", ONE_PIXEL_PNG);
    const outcome = await executeReadFile({ path: filePath }, { workspaceRoot: dir });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const [textBlock, imageBlock] = resultOf(outcome).content;
    expect(textBlock.type).toBe("text");
    expect(imageBlock.type).toBe("image");
    if (imageBlock.type !== "image") return;
    expect(imageBlock.mediaType).toBe("image/png");
    expect(imageBlock.data).toBe(ONE_PIXEL_PNG.toString("base64"));
  });

  it("returns ReadFileImageNeedsMultimodal when the model cannot see images", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "one.png", ONE_PIXEL_PNG);
    const error = errorOf(
      await executeReadFile({ path: filePath }, { workspaceRoot: dir, supportsMultimodal: false }),
    );
    expect(error.code).toBe(DataCode.ReadFileImageNeedsMultimodal);
  });
});

describe("read_file: concurrency", () => {
  it("returns the same result under concurrent calls on one file", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "concurrent.txt", makeLines(200));
    const inputs: ReadFileInput[] = [
      { path: filePath, start_line: 1, limit: 20 },
      { path: filePath, start_line: 51, limit: 20 },
      { path: filePath, start_line: 101, limit: 20 },
      { path: filePath, start_line: 151, limit: 20 },
      { path: filePath, start_line: 1, end_line: 10 },
      { path: filePath, start_line: 50, end_line: 70 },
      { path: filePath, start_line: 190 },
      { path: filePath, tail_lines: 20 },
    ];

    const baseline: string[] = [];
    for (const input of inputs) {
      baseline.push(textOf(await executeReadFile(input, { workspaceRoot: dir })));
    }
    const concurrent = await Promise.all(
      inputs.map((input) => executeReadFile(input, { workspaceRoot: dir }).then(textOf)),
    );
    expect(concurrent).toEqual(baseline);
  });

  it("handles concurrent reads across different files", async () => {
    const dir = await makeDir();
    const files = await Promise.all(
      ["a.txt", "b.txt", "c.txt", "d.txt"].map((name, index) =>
        makeFile(dir, name, makeLines(50, `${name}-line-`)).then((path) => ({ path, index })),
      ),
    );
    const results = await Promise.all(
      files.map(({ path, index }) =>
        executeReadFile({ path, start_line: index * 10 + 1, limit: 10 }, { workspaceRoot: dir }).then(textOf),
      ),
    );
    for (const [index, text] of results.entries()) {
      expect(text).toContain(`| Lines ${index * 10 + 1}-${index * 10 + 10} of 50 | `);
    }
  });

  it("keeps each concurrently read file identifiable by its header path", async () => {
    const dir = await makeDir();
    const content = makeLines(20);
    const [a, b] = await Promise.all([
      makeFile(dir, "same-a.txt", content),
      makeFile(dir, "same-b.txt", content),
    ]);
    const [textA, textB] = await Promise.all([
      executeReadFile({ path: a }, { workspaceRoot: dir }).then(textOf),
      executeReadFile({ path: b }, { workspaceRoot: dir }).then(textOf),
    ]);
    const firstA = textA.split("\n")[0] ?? "";
    const firstB = textB.split("\n")[0] ?? "";
    expect(firstA).toContain(`[File: ${relative(dir, a)} |`);
    expect(firstB).toContain(`[File: ${relative(dir, b)} |`);
    expect(firstA).not.toBe(firstB);
  });
});

describe("read_file: tool definition", () => {
  it("exposes the expected schema without offset", () => {
    const schema = ReadFile.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(ReadFile.name).toBe("read_file");
    expect(schema.required).toEqual(["path"]);
    expect(Object.keys(schema.properties ?? {})).toEqual([
      "path",
      "start_line",
      "end_line",
      "limit",
      "max_line_chars",
      "tail_lines",
    ]);
    const properties = schema.properties ?? {};
    expect(properties["path"]).toMatchObject({ type: "string", minLength: 1 });
    expect(properties["start_line"]).toMatchObject({ type: "integer", minimum: 1 });
    expect(properties["end_line"]).toMatchObject({ type: "integer", minimum: -1 });
    expect(properties["limit"]).toMatchObject({ type: "integer", minimum: 1 });
    expect(properties["max_line_chars"]).toMatchObject({ type: "integer", minimum: 1 });
    expect(properties["tail_lines"]).toMatchObject({ type: "integer", minimum: 1 });
    expect(properties["start_line"]).toHaveProperty("description", expect.stringContaining("offset"));
  });
});

describe("read_file: content edge cases", () => {
  it("clamps max_line_chars below the floor instead of failing", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "long.txt", "x".repeat(120));
    const text = textOf(
      await executeReadFile({ path: filePath, max_line_chars: 1 }, { workspaceRoot: dir }),
    );
    expect(text).toContain("—(line truncated at 80 chars)");
  });

  it("preserves a UTF-8 BOM on the first line", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "bom.txt", "\uFEFFfirst\nsecond\n");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("1| \uFEFFfirst");
  });

  it("reads a file without a trailing newline without adding a line", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "noeol.txt", "a\nb");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("Lines 1-2 of 2");
    expect(text).toContain("2| b");
  });

  it("does not add a phantom line for a trailing newline", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "eol.txt", "a\n");
    const text = textOf(await executeReadFile({ path: filePath }, { workspaceRoot: dir }));
    expect(text).toContain("Lines 1-1 of 1");
  });

  it("handles start_line at EOF, end_line=-1 with limit, and an oversized tail", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "three.txt", "a\nb\nc\n");

    const atEnd = textOf(
      await executeReadFile({ path: filePath, start_line: 3 }, { workspaceRoot: dir }),
    );
    expect(atEnd).toContain("Lines 3-3 of 3");
    expect(atEnd).toContain("3| c");

    const toEof = textOf(
      await executeReadFile({ path: filePath, end_line: -1, limit: 1 }, { workspaceRoot: dir }),
    );
    expect(toEof).toContain("Lines 1-3 of 3");

    const tail = textOf(
      await executeReadFile({ path: filePath, tail_lines: 100 }, { workspaceRoot: dir }),
    );
    expect(tail).toContain("Lines 1-3 of 3");
  });

  it("returns ReadFileWindowInvalid when start_line exceeds the file", async () => {
    const dir = await makeDir();
    const filePath = await makeFile(dir, "three.txt", "a\nb\nc\n");
    const error = errorOf(
      await executeReadFile({ path: filePath, start_line: 10 }, { workspaceRoot: dir }),
    );
    expect(error.code).toBe(DataCode.ReadFileWindowInvalid);
    expect(error.message).toContain("exceeds total lines");
  });
});
