// apply_patch 应用层测试：顺序应用、非原子失败、EOL 保留、容错定位。

import { describe, expect, it } from "vitest";

import {
  ApplyPatchFailure,
  applyHunks,
  parsePatch,
  type PatchIo,
} from "../../src/tools/share/patches/index.js";

interface MemoryIo {
  files: Map<string, string>;
  directories: Set<string>;
  io: PatchIo;
  removed: string[];
}

function memoryIo(initial: Record<string, string> = {}): MemoryIo {
  const files = new Map(Object.entries(initial));
  const directories = new Set<string>();
  const removed: string[] = [];
  const io: PatchIo = {
    async readText(path) {
      return files.has(path) ? files.get(path)! : null;
    },
    async writeText(path, content) {
      files.set(path, content);
    },
    async remove(path) {
      if (!files.has(path)) throw new Error(`ENOENT: no such file, unlink '${path}'`);
      files.delete(path);
      removed.push(path);
    },
    async isDirectory(path) {
      return directories.has(path);
    },
  };
  return { files, directories, io, removed };
}

async function failureOf(run: Promise<unknown>): Promise<ApplyPatchFailure> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(ApplyPatchFailure);
    return error as ApplyPatchFailure;
  }
  throw new Error("expected applyHunks to fail");
}

function patch(...body: string[]): string {
  return ["*** Begin Patch", ...body, "*** End Patch"].join("\n");
}

describe("applyHunks", () => {
  it("adds a file and reports it as added", async () => {
    const { files, io } = memoryIo();
    const result = await applyHunks(parsePatch(patch("*** Add File: a.txt", "+hello", "+world")), io);

    expect(files.get("a.txt")).toBe("hello\nworld\n");
    expect(result.changes).toEqual([{ kind: "add", path: "a.txt" }]);
    expect(result.affected.added).toEqual(["a.txt"]);
  });

  it("overwrites an existing file with Add", async () => {
    const { files, io } = memoryIo({ "a.txt": "old\n" });
    await applyHunks(parsePatch(patch("*** Add File: a.txt", "+new")), io);

    expect(files.get("a.txt")).toBe("new\n");
  });

  it("deletes a file", async () => {
    const { files, io, removed } = memoryIo({ "a.txt": "bye\n" });
    const result = await applyHunks(parsePatch(patch("*** Delete File: a.txt")), io);

    expect(files.has("a.txt")).toBe(false);
    expect(removed).toEqual(["a.txt"]);
    expect(result.affected.deleted).toEqual(["a.txt"]);
  });

  it("refuses to delete a directory", async () => {
    const memory = memoryIo();
    memory.directories.add("d");

    const failure = await failureOf(
      applyHunks(parsePatch(patch("*** Delete File: d")), memory.io),
    );
    expect(failure.message).toContain("Failed to delete file d: path is a directory");
    expect(failure.changes).toEqual([]);
  });

  it("replaces expected lines in an update hunk", async () => {
    const { files, io } = memoryIo({ "a.txt": "one\ntwo\n" });
    const result = await applyHunks(
      parsePatch(patch("*** Update File: a.txt", "@@", "-two", "+2")),
      io,
    );

    expect(files.get("a.txt")).toBe("one\n2\n");
    expect(result.changes).toEqual([{ kind: "update", path: "a.txt" }]);
  });

  it("keeps context lines untouched", async () => {
    const { files, io } = memoryIo({ "a.txt": "one\ntwo\nthree\n" });
    await applyHunks(
      parsePatch(patch("*** Update File: a.txt", "@@", " one", "-two", "+2", " three")),
      io,
    );

    expect(files.get("a.txt")).toBe("one\n2\nthree\n");
  });

  it("fails when the file to update is missing", async () => {
    const memory = memoryIo();
    const failure = await failureOf(
      applyHunks(parsePatch(patch("*** Update File: missing.txt", "@@", "-x", "+y")), memory.io),
    );
    expect(failure.message).toBe("Failed to read file to update missing.txt");
    expect(failure.changes).toEqual([]);
  });

  it("fails when expected lines are not found", async () => {
    const { io } = memoryIo({ "a.txt": "one\n" });
    const failure = await failureOf(
      applyHunks(parsePatch(patch("*** Update File: a.txt", "@@", "-nope", "+x")), io),
    );
    expect(failure.message).toContain("Failed to find expected lines in a.txt:\nnope");
  });

  it("moves a file by writing the destination, then removing the source", async () => {
    const { files, io } = memoryIo({ "a.txt": "x\n" });
    const result = await applyHunks(
      parsePatch(patch("*** Update File: a.txt", "*** Move to: b.txt", "@@", "-x", "+y")),
      io,
    );

    expect(files.get("b.txt")).toBe("y\n");
    expect(files.has("a.txt")).toBe(false);
    expect(result.changes).toEqual([{ kind: "update", path: "b.txt", from: "a.txt" }]);
  });

  it("keeps the destination as an add when the source removal fails", async () => {
    const memory = memoryIo({ "a.txt": "x\n" });
    memory.io.remove = async (path) => {
      throw new Error(`EBUSY: ${path}`);
    };

    const failure = await failureOf(
      applyHunks(
        parsePatch(patch("*** Update File: a.txt", "*** Move to: b.txt", "@@", "-x", "+y")),
        memory.io,
      ),
    );

    expect(failure.message).toContain("Failed to remove original a.txt: EBUSY: a.txt");
    expect(memory.files.get("b.txt")).toBe("y\n");
    expect(failure.changes).toEqual([{ kind: "add", path: "b.txt" }]);
  });

  it("reports only the hunks applied before the failure", async () => {
    const memory = memoryIo();
    const failure = await failureOf(
      applyHunks(
        parsePatch(
          patch("*** Add File: a.txt", "+first", "*** Update File: missing.txt", "@@", "-x", "+y"),
        ),
        memory.io,
      ),
    );

    expect(memory.files.get("a.txt")).toBe("first\n");
    expect(failure.changes).toEqual([{ kind: "add", path: "a.txt" }]);
  });

  it("rejects an empty patch list", async () => {
    const failure = await failureOf(applyHunks([], memoryIo().io));
    expect(failure.message).toBe("No files were modified.");
  });

  it("preserves CRLF line endings across a replacement", async () => {
    const { files, io } = memoryIo({ "a.txt": "a\r\nb\r\n" });
    await applyHunks(parsePatch(patch("*** Update File: a.txt", "@@", "-b", "+c")), io);

    expect(files.get("a.txt")).toBe("a\r\nc\r\n");
  });

  it("matches lines after normalizing Unicode punctuation", async () => {
    const { files, io } = memoryIo({ "a.txt": "dash \u2013 here\n" });
    await applyHunks(
      parsePatch(patch("*** Update File: a.txt", "@@", "-dash - here", "+dash - new")),
      io,
    );

    expect(files.get("a.txt")).toBe("dash - new\n");
  });

  it("appends with End of File by inserting after the last match", async () => {
    const { files, io } = memoryIo({ "a.txt": "x\ny\n" });
    await applyHunks(
      parsePatch(patch("*** Update File: a.txt", "@@", " y", "+z", "*** End of File")),
      io,
    );

    expect(files.get("a.txt")).toBe("x\ny\nz\n");
  });

  it("fails when the file to delete is missing", async () => {
    const memory = memoryIo();
    const failure = await failureOf(
      applyHunks(parsePatch(patch("*** Delete File: missing.txt")), memory.io),
    );
    expect(failure.message).toContain("Failed to delete file missing.txt:");
  });
});
