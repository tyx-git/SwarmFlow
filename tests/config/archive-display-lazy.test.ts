/**
 * R-3：历史页只按需读取涉及窗口的 display。
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  archiveWindow,
  hydrateArchivedDisplay,
  loadArchivedDisplaysForEntries,
  loadArchivedDisplaysForEntriesAsync,
} from "../../src/storage/archive.js";
import { writeGzipJsonlAtomic } from "../../src/storage/gzip-json.js";
import { createAssistantText } from "../../src/context/entry/factories.js";
import type { LogEntry } from "../../src/context/entry/types.js";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmflow-archive-lazy-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function entry(index: number): LogEntry {
  return createAssistantText(`a-${index}`, 1, 0, `display-${index}`, `display-${index}`);
}

/** 写入窗口后把内存条目改成历史页拿到的形态（archived + display 空）。 */
function seedWindow(dir: string, window: number, item: LogEntry): void {
  archiveWindow(dir, window, [item], 0, 0);
  item.archived = true;
  item.display = "";
}

function archivedEntry(index: number): LogEntry {
  const item = entry(index);
  item.archived = true;
  item.display = "";
  return item;
}

describe("归档 display 按窗口懒读", () => {
  it("只读取目标条目所在窗口", () => {
    const dir = makeDir();
    const a = entry(0);
    const b = entry(1);
    seedWindow(dir, 0, a);
    seedWindow(dir, 1, b);
    // 旁边存在一个没有索引的旧窗口：新条目已能被 entryIds 定位，不应被它拖累。
    writeGzipJsonlAtomic(join(dir, "archive", "window-9.json.gz"), [
      { id: "a-old", content: "old", display: "old", meta: {} },
    ]);

    const onlyA = loadArchivedDisplaysForEntries(dir, [a]);
    expect(onlyA.windowsRead).toEqual([0]);
    expect(onlyA.displays.get("a-0")).toBe("display-0");
    expect(onlyA.displays.has("a-1")).toBe(false);

    const both = loadArchivedDisplaysForEntries(dir, [a, b]);
    expect(both.windowsRead).toEqual([0, 1]);
    expect(both.displays.size).toBe(2);
  });

  it("不对旧 JSON archive 做运行时兼容回退", () => {
    const dir = makeDir();
    const c = archivedEntry(2);
    mkdirSync(join(dir, "archive"), { recursive: true });
    writeGzipJsonlAtomic(join(dir, "archive", "window-2.json.gz"), [
      { id: "a-2", content: "display-2", display: "display-2", meta: {} },
    ]);

    const lookup = loadArchivedDisplaysForEntries(dir, [c]);
    expect(lookup.windowsRead).toEqual([]);
    expect(lookup.displays.has("a-2")).toBe(false);
    expect(lookup.unresolved).toEqual(["a-2"]);
  });

  it("hydrateArchivedDisplay 复用同一按需路径", () => {
    const dir = makeDir();
    const a = entry(0);
    const b = entry(1);
    seedWindow(dir, 0, a);
    seedWindow(dir, 1, b);

    expect(hydrateArchivedDisplay(dir, [a, b])).toBe(2);
    expect(a.display).toBe("display-0");
    expect(b.display).toBe("display-1");
  });

  it("异步按需读取每个归档只扫描一次并返回目标display", async () => {
    const dir = makeDir();
    const a = entry(0);
    const b = entry(1);
    seedWindow(dir, 0, a);
    seedWindow(dir, 1, b);

    await expect(loadArchivedDisplaysForEntriesAsync(dir, [a])).resolves.toMatchObject({
      windowsRead: [0],
      displays: new Map([["a-0", "display-0"]]),
      unresolved: [],
    });
  });
});
