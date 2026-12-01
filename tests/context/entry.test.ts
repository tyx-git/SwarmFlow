import { describe, expect, it } from "vitest";

import {
  createCompactMarker,
  createSummary,
  createToolCall,
  createUserMessage,
} from "../../src/context/entry/factories.js";
import { LogIdAllocator } from "../../src/context/entry/ids.js";
import { RefAllocator } from "../../src/context/entry/refs.js";

describe("LogIdAllocator", () => {
  it("按类型前缀递增分配", () => {
    const allocator = new LogIdAllocator();
    expect(allocator.next("user_message")).toBe("user-001");
    expect(allocator.next("user_message")).toBe("user-002");
    expect(allocator.next("tool_call")).toBe("tc-001");
    expect(allocator.getCounter("tool_call")).toBe(1);
  });

  it("restoreFrom 从最大序号恢复；mergeFrom 只向上合并", () => {
    const allocator = new LogIdAllocator();
    allocator.next("user_message");
    allocator.restoreFrom([{ id: "user-007" }, { id: "tc-003" }] as never);
    expect(allocator.next("user_message")).toBe("user-008");
    expect(allocator.next("tool_call")).toBe("tc-004");
    allocator.mergeFrom([{ id: "user-002" }] as never);
    expect(allocator.next("user_message")).toBe("user-009");
  });

  it("restoreCounters 忽略非法值且只向上合并", () => {
    const allocator = new LogIdAllocator();
    allocator.restoreCounters({ user: 5, tc: -1, bad: 1.5 });
    expect(allocator.next("user_message")).toBe("user-006");
    expect(allocator.getCounter("tool_call")).toBe(0);
  });
});

describe("RefAllocator", () => {
  it("生成 mNNNNN 并可从 meta.msgRef 恢复", () => {
    const refs = new RefAllocator();
    expect(refs.next()).toBe("m00001");
    expect(refs.next()).toBe("m00002");
    refs.restoreFrom([{ meta: { msgRef: "m00010" } }] as never);
    expect(refs.next()).toBe("m00011");
    expect(refs.snapshotCounters()).toBe(11);
  });
});

describe("entry factories", () => {
  it("createUserMessage 设置 apiRole/tuiVisible/meta", () => {
    const entry = createUserMessage("user-001", 1, "hello", {
      contextId: "§ab12§",
      msgRef: "m00001",
    });
    expect(entry.apiRole).toBe("user");
    expect(entry.tuiVisible).toBe(true);
    expect(entry.display).toBe("hello");
    expect(entry.meta).toMatchObject({ contextId: "§ab12§", msgRef: "m00001" });
  });

  it("createSummary 复制覆盖列表，不受入参后续修改影响", () => {
    const entryIds = ["user-001", "tc-001"];
    const refs = ["m00001"];
    const entry = createSummary("summary-001", 2, "cp-001", "summary text", entryIds, refs, 1);
    entryIds.push("late-id");
    refs.push("m00002");
    expect(entry.content.coveredEntryIds).toEqual(["user-001", "tc-001"]);
    expect(entry.content.coveredRefs).toEqual(["m00001"]);
    expect(entry.content.summaryDepth).toBe(1);
    expect(entry.apiRole).toBe("assistant");
    expect(entry.meta).toMatchObject({ checkpointId: "cp-001" });
  });

  it("tool call 与 compact marker 写入类型化 content/meta", () => {
    const call = createToolCall("tc-001", 1, 1, {
      id: "call-1",
      name: "read_file",
      arguments: { path: "a.txt" },
    });
    expect(call.meta).toMatchObject({ toolCallId: "call-1", toolName: "read_file" });
    expect(call.content).toMatchObject({ name: "read_file", arguments: { path: "a.txt" } });

    const marker = createCompactMarker("cm-001", 2, "auto_compact");
    expect(marker.content.markerType).toBe("auto_compact");
    expect(marker.apiRole).toBeNull();
  });
});
