import { describe, expect, it } from "vitest";

import {
  coercePathString,
  coerceStringArray,
  repairAutolinkPath,
  repairToStringArray,
  setArgRepairSink,
  type ArgRepairKind,
} from "../../src/tools/repair.js";

describe("repairToStringArray — 形状修复", () => {
  it("解析字符串化的 JSON 数组并 trim 元素", () => {
    expect(repairToStringArray('["a "," b","c"]')).toEqual({
      value: ["a", "b", "c"],
      kind: "json_string_array",
    });
  });

  it("JSON 数组解析先于裸字符串包装（顺序不变量）", () => {
    expect(repairToStringArray('["a","b"]')).toEqual({
      value: ["a", "b"],
      kind: "json_string_array",
    });
  });

  it("JSON 数组元素含非字符串时拒绝修复", () => {
    expect(repairToStringArray("[1,2]")).toBeNull();
    expect(repairToStringArray('["a",1]')).toBeNull();
    expect(repairToStringArray("[true,false]")).toBeNull();
    expect(repairToStringArray("[null]")).toBeNull();
  });

  it("JSON 数组含空元素时拒绝修复", () => {
    expect(repairToStringArray('["a",""]')).toBeNull();
    expect(repairToStringArray('["a","   "]')).toBeNull();
  });

  it("空白字符串视为不可修复", () => {
    expect(repairToStringArray("")).toBeNull();
    expect(repairToStringArray("   ")).toBeNull();
    expect(repairToStringArray("\n\t")).toBeNull();
  });

  it("裸字符串 trim 后包成单元素数组", () => {
    expect(repairToStringArray(" foo ")).toEqual({
      value: ["foo"],
      kind: "bare_string_to_array",
    });
    expect(repairToStringArray("shell-1\n")).toEqual({
      value: ["shell-1"],
      kind: "bare_string_to_array",
    });
  });

  it("非 JSON 的方括号字符串仍按裸字符串包装", () => {
    expect(repairToStringArray("[not json")).toEqual({
      value: ["[not json"],
      kind: "bare_string_to_array",
    });
  });

  it("空 JSON 数组解析为空数组", () => {
    expect(repairToStringArray("[]")).toEqual({ value: [], kind: "json_string_array" });
    expect(repairToStringArray("[ ]")).toEqual({ value: [], kind: "json_string_array" });
  });

  it("空对象占位符解包为空数组", () => {
    expect(repairToStringArray({})).toEqual({ value: [], kind: "object_placeholder_unwrap" });
  });

  it("对象值解包并 trim", () => {
    expect(repairToStringArray({ "0": "x ", "1": " y" })).toEqual({
      value: ["x", "y"],
      kind: "object_placeholder_unwrap",
    });
  });

  it("对象值含空字符串或非字符串时拒绝修复", () => {
    expect(repairToStringArray({ a: "" })).toBeNull();
    expect(repairToStringArray({ a: "  " })).toBeNull();
    expect(repairToStringArray({ a: 1 })).toBeNull();
  });

  it("不可修复类型返回 null", () => {
    expect(repairToStringArray(42)).toBeNull();
    expect(repairToStringArray(null)).toBeNull();
    expect(repairToStringArray(true)).toBeNull();
    expect(repairToStringArray([])).toBeNull();
  });
});

describe("coerceStringArray — 遥测上报", () => {
  it("上报数组修复类型，未采纳时不上报", () => {
    const seen: ArgRepairKind[] = [];
    setArgRepairSink(({ kind }) => seen.push(kind));
    try {
      expect(coerceStringArray("kill_agent", "ids", '["a"]')).toEqual(["a"]);
      expect(coerceStringArray("kill_agent", "ids", "[1,2]")).toBeNull();
      expect(coerceStringArray("kill_agent", "ids", "")).toBeNull();
      expect(coerceStringArray("kill_agent", "ids", "bare")).toEqual(["bare"]);
      expect(seen).toEqual(["json_string_array", "bare_string_to_array"]);
    } finally {
      setArgRepairSink(null);
    }
  });

  it("遥测抛出异常不影响返回值", () => {
    setArgRepairSink(() => {
      throw new Error("boom");
    });
    try {
      expect(coerceStringArray("t", "k", "x")).toEqual(["x"]);
    } finally {
      setArgRepairSink(null);
    }
  });
});

describe("repairAutolinkPath — 退化 markdown 自动链接", () => {
  it("链接文本等于去协议 URL 时解包", () => {
    expect(repairAutolinkPath("[notes.md](http://notes.md)")).toEqual({
      value: "notes.md",
      repaired: true,
    });
  });

  it("链接文本等于 URL 原文（无协议）时解包", () => {
    expect(repairAutolinkPath("[a/b.txt](a/b.txt)")).toEqual({
      value: "a/b.txt",
      repaired: true,
    });
  });

  it("真正的 markdown 链接与纯路径保持不变", () => {
    expect(repairAutolinkPath("[click](https://example.com)")).toEqual({
      value: "[click](https://example.com)",
      repaired: false,
    });
    expect(repairAutolinkPath("/Users/x/proj/notes.md")).toEqual({
      value: "/Users/x/proj/notes.md",
      repaired: false,
    });
  });

  it("coercePathString 上报 autolink 修复，普通路径不上报", () => {
    const seen: ArgRepairKind[] = [];
    setArgRepairSink(({ kind }) => seen.push(kind));
    try {
      expect(coercePathString("read_file", "path", "[notes.md](http://notes.md)")).toBe("notes.md");
      expect(coercePathString("read_file", "path", "/x/y.md")).toBe("/x/y.md");
      expect(seen).toEqual(["autolink_path_unwrap"]);
    } finally {
      setArgRepairSink(null);
    }
  });
});

describe("repair — 回退与边界补充", () => {
  it("畸形 JSON 数组回退为裸字符串包装", () => {
    expect(repairToStringArray('["a",]')).toEqual({
      value: ['["a",]'],
      kind: "bare_string_to_array",
    });
  });

  it("非数组 JSON 文本按裸字符串包装", () => {
    expect(repairToStringArray('{"a":"b"}')).toEqual({
      value: ['{"a":"b"}'],
      kind: "bare_string_to_array",
    });
  });

  it("undefined 与嵌套对象值返回 null", () => {
    expect(repairToStringArray(undefined)).toBeNull();
    expect(repairToStringArray({ a: { b: "x" } })).toBeNull();
  });

  it("带外层空白的 autolink 解包后不含空白", () => {
    expect(repairAutolinkPath(" [a.txt](http://a.txt) ")).toEqual({
      value: "a.txt",
      repaired: true,
    });
  });

  it("coerceStringArray 上报完整 tool/key/kind", () => {
    const seen: Array<{ tool: string; key: string; kind: ArgRepairKind }> = [];
    setArgRepairSink((info) => seen.push(info));
    try {
      expect(coerceStringArray("kill_agent", "ids", "s1")).toEqual(["s1"]);
      expect(seen).toEqual([{ tool: "kill_agent", key: "ids", kind: "bare_string_to_array" }]);
    } finally {
      setArgRepairSink(null);
    }
  });
});
