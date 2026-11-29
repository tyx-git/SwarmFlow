// Codex apply_patch 解析器测试：补丁标记、hunk 归属、错误文案。

import { describe, expect, it } from "vitest";

import { parsePatch, ParseError } from "../../src/tools/share/patches/index.js";

function catchParseError(patch: string): ParseError {
  try {
    parsePatch(patch);
  } catch (error) {
    expect(error).toBeInstanceOf(ParseError);
    return error as ParseError;
  }
  throw new Error("expected parsePatch to throw");
}

describe("parsePatch", () => {
  it("parses an Add File hunk with a trailing newline", () => {
    const patch = ["*** Begin Patch", "*** Add File: a.txt", "+hello", "+world", "*** End Patch"].join("\n");

    expect(parsePatch(patch)).toEqual([
      { kind: "add", path: "a.txt", contents: "hello\nworld\n" },
    ]);
  });

  it("parses a Delete File hunk", () => {
    const patch = ["*** Begin Patch", "*** Delete File: old.txt", "*** End Patch"].join("\n");

    expect(parsePatch(patch)).toEqual([{ kind: "delete", path: "old.txt" }]);
  });

  it("parses an Update hunk without context lines", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");

    expect(parsePatch(patch)).toEqual([
      {
        kind: "update",
        path: "a.txt",
        movePath: null,
        chunks: [
          {
            changeContext: null,
            oldLines: ["old"],
            newLines: ["new"],
            contextLineIndices: [],
            isEndOfFile: false,
          },
        ],
      },
    ]);
  });

  it("keeps context lines on both sides of a change", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      " old",
      "-before",
      "+after",
      " after",
      "*** End Patch",
    ].join("\n");

    expect(parsePatch(patch)[0]).toMatchObject({
      kind: "update",
      path: "a.txt",
      chunks: [
        {
          changeContext: null,
          oldLines: ["old", "before", "after"],
          newLines: ["old", "after", "after"],
          contextLineIndices: [
            [0, 0],
            [2, 2],
          ],
          isEndOfFile: false,
        },
      ],
    });
  });

  it("records the @@ anchor as changeContext", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@ function start",
      "-line",
      "+LINE",
      "*** End Patch",
    ].join("\n");

    expect(parsePatch(patch)[0]).toMatchObject({
      chunks: [{ changeContext: "function start" }],
    });
  });

  it("parses Move to", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "*** Move to: b.txt",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");

    expect(parsePatch(patch)[0]).toMatchObject({ kind: "update", path: "a.txt", movePath: "b.txt" });
  });

  it("marks the last chunk as End of File", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.txt",
      "@@",
      " tail",
      "+more",
      "*** End of File",
      "*** End Patch",
    ].join("\n");

    expect(parsePatch(patch)[0]).toMatchObject({
      chunks: [
        {
          oldLines: ["tail"],
          newLines: ["tail", "more"],
          contextLineIndices: [[0, 0]],
          isEndOfFile: true,
        },
      ],
    });
  });

  it("normalizes CRLF line endings", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: a.txt",
      "+one",
      "+two",
      "*** End Patch",
    ].join("\r\n");

    expect(parsePatch(patch)).toEqual([{ kind: "add", path: "a.txt", contents: "one\ntwo\n" }]);
  });

  it("strips formatting blank lines around headers and the end marker", () => {
    const patch = [
      "*** Begin Patch",
      "",
      "*** Add File: a.txt",
      "",
      "+x",
      "",
      "*** End Patch",
      "",
    ].join("\n");

    expect(parsePatch(patch)).toEqual([{ kind: "add", path: "a.txt", contents: "x\n" }]);
  });

  it("rejects a patch that does not start with Begin Patch", () => {
    const error = catchParseError(["*** End Patch"].join("\n"));

    expect(error.kind).toBe("invalid_patch");
    expect(error.message).toBe("The first line of the patch must be '*** Begin Patch'");
  });

  it("rejects a patch that does not end with End Patch", () => {
    const error = catchParseError(["*** Begin Patch", "*** Add File: a.txt", "+x"].join("\n"));

    expect(error.kind).toBe("invalid_patch");
    expect(error.message).toBe("The last line of the patch must be '*** End Patch'");
  });

  it("rejects an invalid hunk header with its line number", () => {
    const error = catchParseError(["*** Begin Patch", "not a header", "*** End Patch"].join("\n"));

    expect(error.kind).toBe("invalid_hunk");
    expect(error.lineNumber).toBe(2);
    expect(error.message).toContain("'not a header' is not a valid hunk header");
  });

  it("rejects an update hunk without chunks", () => {
    const error = catchParseError(["*** Begin Patch", "*** Update File: a.txt", "*** End Patch"].join("\n"));

    expect(error.kind).toBe("invalid_hunk");
    expect(error.lineNumber).toBe(2);
    expect(error.message).toBe("Update file hunk for path 'a.txt' is empty");
  });

  it("rejects an update chunk without lines", () => {
    const error = catchParseError(
      ["*** Begin Patch", "*** Update File: a.txt", "@@", "*** End Patch"].join("\n"),
    );

    expect(error.kind).toBe("invalid_hunk");
    expect(error.lineNumber).toBe(4);
    expect(error.message).toBe("Update hunk does not contain any lines");
  });
});
