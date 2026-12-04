// apply_patch 工具测试：零参数补丁、路径解析、预检、顺序应用、原子写与错误文案。

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FILE_CONTENT_MAX_BYTES } from "../../src/env.js";
import { isToolsSuccess, type ToolsResult } from "../../src/error/base.js";
import type { ToolOutcome, ToolResult } from "../../src/tools/share/types.js";
import { executeApplyPatch } from "../../src/tools/apply_patch.js";
import { ApplyPatch } from "../../src/tools/regtools.js";
import { BEGIN_PATCH_MARKER, END_PATCH_MARKER } from "../../src/tools/share/patches/index.js";
import { DataCode } from "../../src/error/base.js";

const roots: string[] = [];

function createWorkspace(): string {
  const root = join(".tmp", "tests", "apply_patch", randomUUID());
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function patch(...body: string[]): string {
  return ["*** Begin Patch", ...body, "*** End Patch"].join("\n");
}

function withPatch(workspaceRoot: string, patchText: string | undefined) {
  return { workspaceRoot, patchText };
}

function expectOk(outcome: ToolOutcome): ToolResult {
  if (!isToolsSuccess<ToolResult>(outcome)) {
    throw new Error(`expected ok, got ${outcome.code}: ${outcome.message}`);
  }
  return outcome.message;
}

function expectErr(outcome: ToolOutcome): ToolsResult<string> {
  if (isToolsSuccess(outcome)) throw new Error("expected an error outcome");
  return outcome;
}

function textOf(result: ToolResult): string {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("expected a text block");
  return block.text;
}

function tempLeftovers(root: string): string[] {
  return readdirSync(root).filter((name) => name.includes(".tmp-"));
}

describe("apply_patch tool definition", () => {
  it("declares a zero-argument apply_patch tool", () => {
    expect(ApplyPatch.name).toBe("apply_patch");
    expect(ApplyPatch.inputSchema).toMatchObject({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    });
  });
});

describe("executeApplyPatch", () => {
  it("adds a file from a patch in the message body", async () => {
    const root = createWorkspace();
    const result = expectOk(
      await executeApplyPatch({}, withPatch(root, patch("*** Add File: a.txt", "+hello", "+world"))),
    );

    expect(textOf(result)).toBe("Success. Updated the following files:\nA a.txt");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hello\nworld\n");
    expect(result.meta?.changedPaths).toEqual(["a.txt"]);
    expect(tempLeftovers(root)).toEqual([]);
  });

  it("creates missing parent directories", async () => {
    const root = createWorkspace();
    expectOk(
      await executeApplyPatch({}, withPatch(root, patch("*** Add File: sub/dir/b.txt", "+x"))),
    );

    expect(readFileSync(join(root, "sub", "dir", "b.txt"), "utf8")).toBe("x\n");
  });

  it("overwrites an existing file with Add", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "old\n");
    expectOk(await executeApplyPatch({}, withPatch(root, patch("*** Add File: a.txt", "+new"))));

    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("new\n");
  });

  it("deletes a file", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "bye\n");
    const result = expectOk(
      await executeApplyPatch({}, withPatch(root, patch("*** Delete File: a.txt"))),
    );

    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expect(textOf(result)).toBe("Success. Updated the following files:\nD a.txt");
  });

  it("updates a file and preserves CRLF endings", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "a\r\nb\r\n");
    const result = expectOk(
      await executeApplyPatch({}, withPatch(root, patch("*** Update File: a.txt", "@@", "-b", "+c"))),
    );

    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a\r\nc\r\n");
    expect(textOf(result)).toBe("Success. Updated the following files:\nM a.txt");
  });

  it("moves a file and reports M with the source", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "old\n");
    const result = expectOk(
      await executeApplyPatch(
        {},
        withPatch(
          root,
          patch("*** Update File: a.txt", "*** Move to: b.txt", "@@", "-old", "+new"),
        ),
      ),
    );

    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expect(textOf(result)).toBe("Success. Updated the following files:\nM b.txt");
    expect(result.meta?.patchFiles).toEqual([{ kind: "M", path: "b.txt", from: "a.txt" }]);
  });

  it("returns EditParseError and writes nothing for an invalid patch", async () => {
    const root = createWorkspace();
    const invalid = ["*** Begin Patch", "*** Add File: a.txt", "+x"].join("\n");
    const error = expectErr(await executeApplyPatch({}, withPatch(root, invalid)));

    expect(error.code).toBe(DataCode.EditParseError);
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects duplicate paths before writing anything", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "x\n");
    const error = expectErr(
      await executeApplyPatch(
        {},
        withPatch(
          root,
          patch(
            "*** Update File: a.txt",
            "@@",
            "-x",
            "+y",
            "*** Update File: a.txt",
            "@@",
            "-y",
            "+z",
          ),
        ),
      ),
    );

    expect(error.code).toBe(DataCode.EditDuplicatePath);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("x\n");
  });

  it("rejects a Move whose destination equals the source", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "x\n");
    const error = expectErr(
      await executeApplyPatch(
        {},
        withPatch(root, patch("*** Update File: a.txt", "*** Move to: a.txt", "@@", "-x", "+y")),
      ),
    );

    expect(error.code).toBe(DataCode.EditMoveSamePath);
  });

  it("rejects a missing patch body", async () => {
    const root = createWorkspace();
    const error = expectErr(await executeApplyPatch({}, withPatch(root, "   ")));

    expect(error.code).toBe(DataCode.EditMissingPatch);
    expect(error.message).toContain(BEGIN_PATCH_MARKER);
    expect(error.message).toContain(END_PATCH_MARKER);
  });

  it("fails preflight for a missing file to update", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, patch("*** Update File: missing.txt", "@@", "-x", "+y"))),
    );

    expect(error.code).toBe(DataCode.EditPathInvalid);
    expect(existsSync(join(root, "missing.txt"))).toBe(false);
  });

  it("fails preflight before writing when a later hunk is invalid", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch(
        {},
        withPatch(
          root,
          patch("*** Add File: first.txt", "+x", "*** Update File: missing.txt", "@@", "-x", "+y"),
        ),
      ),
    );

    expect(error.code).toBe(DataCode.EditPathInvalid);
    expect(existsSync(join(root, "first.txt"))).toBe(false);
  });

  it("rejects updating a directory", async () => {
    const root = createWorkspace();
    mkdirSync(join(root, "dir"));
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, patch("*** Update File: dir", "@@", "-x", "+y"))),
    );

    expect(error.code).toBe(DataCode.EditNotAFile);
  });

  it("rejects deleting a directory", async () => {
    const root = createWorkspace();
    mkdirSync(join(root, "dir"));
    const error = expectErr(await executeApplyPatch({}, withPatch(root, patch("*** Delete File: dir"))));

    expect(error.code).toBe(DataCode.EditNotAFile);
  });

  it("rejects binary files", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, patch("*** Update File: bin.dat", "@@", "-A", "+B"))),
    );

    expect(error.code).toBe(DataCode.EditBinaryFile);
  });

  it("rejects files above the 50 MB limit and leaves them untouched", async () => {
    const root = createWorkspace();
    const big = join(root, "big.txt");
    writeFileSync(big, "");
    truncateSync(big, FILE_CONTENT_MAX_BYTES + 1);

    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, patch("*** Update File: big.txt", "@@", "-x", "+y"))),
    );

    expect(error.code).toBe(DataCode.EditFileTooLarge);
    expect(statSync(big).size).toBe(FILE_CONTENT_MAX_BYTES + 1);
  });

  it("accepts an absolute path inside the workspace and shows it relative", async () => {
    const root = createWorkspace();
    const absolute = resolve(root, "abs.txt");
    const result = expectOk(
      await executeApplyPatch({}, withPatch(root, patch(`*** Add File: ${absolute}`, "+x"))),
    );

    expect(readFileSync(absolute, "utf8")).toBe("x\n");
    expect(textOf(result)).toBe("Success. Updated the following files:\nA abs.txt");
  });

  it("accepts an absolute path outside the workspace and shows it absolute", async () => {
    const root = createWorkspace();
    const outside = resolve(".tmp", "tests", "apply_patch", `${randomUUID()}-outside`);
    roots.push(outside);
    mkdirSync(outside, { recursive: true });
    const absolute = join(outside, "out.txt");

    const result = expectOk(
      await executeApplyPatch({}, withPatch(root, patch(`*** Add File: ${absolute}`, "+x"))),
    );

    expect(readFileSync(absolute, "utf8")).toBe("x\n");
    expect(textOf(result)).toBe(`Success. Updated the following files:\nA ${absolute}`);
  });

  it("treats / and \\ path separators alike", async () => {
    const root = createWorkspace();
    const result = expectOk(
      await executeApplyPatch({}, withPatch(root, patch("*** Add File: sub\\dir\\c.txt", "+x"))),
    );

    expect(readFileSync(join(root, "sub", "dir", "c.txt"), "utf8")).toBe("x\n");
    expect(textOf(result)).toBe("Success. Updated the following files:\nA sub\\dir\\c.txt");
  });
});

describe("edit: patch format variants", () => {
  it("rejects a patch missing the end marker", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, "*** Begin Patch\n*** Add File: a.txt\n+x")),
    );
    expect(error.code).toBe(DataCode.EditParseError);
    expect(error.message).toContain("last line");
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects a patch missing the begin marker", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, "*** Add File: a.txt\n+x\n*** End Patch")),
    );
    expect(error.code).toBe(DataCode.EditParseError);
    expect(error.message).toContain("first line");
  });

  it("rejects text outside the patch markers", async () => {
    const root = createWorkspace();
    const before = expectErr(
      await executeApplyPatch({}, withPatch(root, `junk\n${patch("*** Add File: a.txt", "+x")}`)),
    );
    expect(before.code).toBe(DataCode.EditParseError);
    expect(before.message).toContain("first line");

    const after = expectErr(
      await executeApplyPatch({}, withPatch(root, `${patch("*** Add File: b.txt", "+x")}\njunk`)),
    );
    expect(after.code).toBe(DataCode.EditParseError);
    expect(after.message).toContain("last line");
  });

  it("rejects an unknown hunk marker with its line number", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, patch("*** Rename File: a.txt"))),
    );
    expect(error.code).toBe(DataCode.EditParseError);
    expect(error.message).toContain("not a valid hunk header");
    expect(error.message).toContain("line 2");
  });

  it("rejects an Add header without a path", async () => {
    const root = createWorkspace();
    const error = expectErr(await executeApplyPatch({}, withPatch(root, patch("*** Add File:", "+x"))));
    expect(error.code).toBe(DataCode.EditParseError);
    expect(error.message).toContain("not a valid hunk header");
  });

  it("reports a patch that contains no file operations", async () => {
    const root = createWorkspace();
    const error = expectErr(await executeApplyPatch({}, withPatch(root, patch())));
    expect(error.code).toBe(DataCode.EditApplyFailed);
    expect(error.message).toContain("No files were modified.");
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects JSON text in the patch body", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, '{"patch":"*** Begin Patch\\n*** End Patch"}')),
    );
    expect(error.code).toBe(DataCode.EditParseError);
    expect(error.message).toContain("first line");
  });

  it("accepts CRLF patch text and writes LF content", async () => {
    const root = createWorkspace();
    const crlf = patch("*** Add File: crlf.txt", "+x").replace(/\n/g, "\r\n");
    const result = expectOk(await executeApplyPatch({}, withPatch(root, crlf)));

    expect(readFileSync(join(root, "crlf.txt"), "utf8")).toBe("x\n");
    expect(textOf(result)).toBe("Success. Updated the following files:\nA crlf.txt");
  });
});

describe("edit: path and apply variants", () => {
  it("fails preflight when deleting a missing file", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, patch("*** Delete File: nope.txt"))),
    );
    expect(error.code).toBe(DataCode.EditPathInvalid);
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects Add over an existing binary file", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    const error = expectErr(
      await executeApplyPatch({}, withPatch(root, patch("*** Add File: bin.dat", "+x"))),
    );
    expect(error.code).toBe(DataCode.EditBinaryFile);
    expect(readFileSync(join(root, "bin.dat"))).toEqual(Buffer.from([0, 1, 2, 3]));
  });

  it("keeps earlier file changes and reports them when a later file fails", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "a\nb\n");
    writeFileSync(join(root, "c.txt"), "x\n");

    const error = expectErr(
      await executeApplyPatch(
        {},
        withPatch(
          root,
          patch("*** Update File: a.txt", "@@", "-a", "+A", "*** Update File: c.txt", "@@", "-nope", "+C"),
        ),
      ),
    );

    expect(error.code).toBe(DataCode.EditApplyFailed);
    expect(error.message).toContain("Applied before the failure:");
    expect(error.message).toContain("M a.txt");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("A\nb\n");
    expect(readFileSync(join(root, "c.txt"), "utf8")).toBe("x\n");
  });

  it("overwrites an existing Move destination and reports the destination", async () => {
    const root = createWorkspace();
    writeFileSync(join(root, "a.txt"), "old\n");
    writeFileSync(join(root, "b.txt"), "existing\n");

    const result = expectOk(
      await executeApplyPatch(
        {},
        withPatch(root, patch("*** Update File: a.txt", "*** Move to: b.txt", "@@", "-old", "+new")),
      ),
    );

    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expect(textOf(result)).toBe("Success. Updated the following files:\nM b.txt");
    expect(result.meta?.patchFiles).toEqual([{ kind: "M", path: "b.txt", from: "a.txt" }]);
  });

  it("detects duplicate paths after lexical normalization", async () => {
    const root = createWorkspace();
    const error = expectErr(
      await executeApplyPatch(
        {},
        withPatch(root, patch("*** Add File: a.txt", "+x", "*** Update File: sub/../a.txt", "@@", "-x", "+y")),
      ),
    );
    expect(error.code).toBe(DataCode.EditDuplicatePath);
    expect(readdirSync(root)).toEqual([]);
  });
});
