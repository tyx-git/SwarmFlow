import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DataCode, PermissionMode } from "../../src/env.js";
import { appError, err, ok } from "../../src/error/base.js";
import { setArgRepairSink } from "../../src/tools/repair.js";
import { EDIT_TOOL } from "../../src/tools/regtools.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolOutcome,
} from "../../src/tools/share/types.js";
import {
  ToolConfigError,
  ToolErrorReason,
  createToolDispatcher,
  type InvalidToolCallReport,
  type ToolCallRequest,
  type ToolDispatchResult,
  type ToolDispatcherOptions,
  type ToolValidationIssue,
} from "../../src/tools/tooldispatch.js";

const dirs: string[] = [];

async function makeWorkspace(): Promise<ToolContext> {
  const dir = join(".tmp", "tests", "tooldispatch", randomUUID());
  dirs.push(dir);
  await mkdir(dir, { recursive: true });
  return { workspaceRoot: dir };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
  setArgRepairSink(null);
});

function firstText(result: ToolDispatchResult): string {
  const block = result.content[0];
  return block !== undefined && block.type === "text" ? block.text : "";
}

function makeTool(
  name: string,
  permission: PermissionMode,
  inputSchema: Record<string, unknown>,
  execute: (
    input: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<ToolOutcome>,
): ToolDefinition<Record<string, unknown>> {
  return {
    name,
    description: "synthetic test tool",
    permission,
    inputSchema,
    execute,
  };
}

function makeDispatcher(
  context: ToolContext,
  overrides: Partial<ToolDispatcherOptions> = {},
): ReturnType<typeof createToolDispatcher> {
  return createToolDispatcher({
    permissionMode: PermissionMode.Yolo,
    getContext: () => context,
    ...overrides,
  });
}

function call(
  tool: string,
  args: unknown,
  extra: Partial<ToolCallRequest> = {},
): ToolCallRequest {
  return {
    tool,
    toolCallId: `call_${tool}`,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
    ...extra,
  };
}

describe("tooldispatch: 成功路径与结果形状", () => {
  it("执行 read_file 并返回统一 JSON 结果", async () => {
    const context = await makeWorkspace();
    await writeFile(join(context.workspaceRoot, "a.txt"), "hello\nworld\n");

    const result = await makeDispatcher(context).dispatch(
      call("read_file", { path: "a.txt" }),
    );

    expect(result.code).toBe(DataCode.Tools);
    expect(result.status).toBe("success");
    expect(result.tool).toBe("read_file");
    expect(result.toolCallId).toBe("call_read_file");
    expect(result.error).toBeUndefined();

    const text = firstText(result);
    expect(text).toContain("[File: a.txt | Lines 1-2 of 2");
    expect(text).toContain("1| hello");
    expect(result.meta?.["displayPath"]).toBe("a.txt");
  });

  it("把 payload 注入 ctx.patchText", async () => {
    const context = await makeWorkspace();
    let seenPayload: string | undefined;

    const tool = makeTool(
      "capture_payload",
      PermissionMode.ReadOnly,
      { type: "object", additionalProperties: false, properties: {} },
      async (_input, ctx) => {
        seenPayload = ctx.patchText;
        return ok({ content: [{ type: "text", text: "captured" }] });
      },
    );

    const dispatcher = makeDispatcher(context, { definitions: [tool] });
    const result = await dispatcher.dispatch(
      call("capture_payload", {}, { payload: "*** Begin Patch\n*** End Patch" }),
    );

    expect(result.status).toBe("success");
    expect(seenPayload).toBe("*** Begin Patch\n*** End Patch");
  });

  it("meta.exitCode 非 0 时返回 NonZeroExit 但保留输出", async () => {
    const context = await makeWorkspace();

    const tool = makeTool(
      "exits_with_two",
      PermissionMode.ReadOnly,
      { type: "object", additionalProperties: false, properties: {} },
      async () => ({
        ok: true,
        value: {
          content: [{ type: "text", text: "partial output" }],
          meta: { exitCode: 2 },
        },
      }),
    );

    const result = await makeDispatcher(context, { definitions: [tool] }).dispatch(
      call("exits_with_two", {}),
    );

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.NonZeroExit);
    expect(result.error?.details?.["exitCode"]).toBe(2);
    expect(firstText(result)).toBe("partial output");
    expect(result.meta?.["exitCode"]).toBe(2);
  });
});

describe("tooldispatch: 非法请求与修复", () => {
  it("未知工具不读取上下文", async () => {
    const context = await makeWorkspace();
    let contextCalls = 0;

    const dispatcher = createToolDispatcher({
      permissionMode: PermissionMode.Yolo,
      getContext: () => {
        contextCalls += 1;
        return context;
      },
    });

    const result = await dispatcher.dispatch(call("does_not_exist", {}));

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.UnknownTool);
    expect(firstText(result)).toContain("Unknown tool 'does_not_exist'");
    expect(contextCalls).toBe(0);
  });

  it("非法 JSON 上报 parse 阶段且不执行", async () => {
    const context = await makeWorkspace();
    const reports: InvalidToolCallReport[] = [];

    const result = await makeDispatcher(context, {
      onInvalidToolCall: (report) => reports.push(report),
    }).dispatch(call("read_file", "{not json"));

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.InvalidArguments);
    expect(result.error?.details?.["stage"]).toBe("parse");
    expect(firstText(result)).toContain("Invalid JSON arguments for 'read_file'");
    expect(reports).toHaveLength(1);
    expect(reports[0]?.stage).toBe("parse");
    expect(reports[0]?.rawArguments).toBe("{not json");
  });

  it("多余字段作为 additionalProperties 违规上报", async () => {
    const context = await makeWorkspace();

    const result = await makeDispatcher(context).dispatch(
      call("read_file", { path: "a.txt", cwd: "." }),
    );

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.InvalidArguments);
    const issues = result.error?.details?.["issues"] as ToolValidationIssue[] | undefined;
    expect(issues?.some((issue) => issue.path === "cwd")).toBe(true);
    expect(issues?.some((issue) => issue.expected === "(not allowed)")).toBe(true);
  });

  it("修复 autolink 路径后成功读取", async () => {
    const context = await makeWorkspace();
    await writeFile(join(context.workspaceRoot, "a.txt"), "hello\n");

    const result = await makeDispatcher(context).dispatch(
      call("read_file", { path: "[a.txt](http://a.txt)" }),
    );

    expect(result.status).toBe("success");
    expect(result.meta?.["displayPath"]).toBe("a.txt");
    expect(result.repairs).toEqual([
      { key: "path", kind: "autolink_path_unwrap" },
    ]);
    expect(firstText(result)).toContain("[File: a.txt | Lines 1-1 of 1");
  });

  it("修复字符串化数组参数", async () => {
    const context = await makeWorkspace();

    const tool = makeTool(
      "echo_names",
      PermissionMode.ReadOnly,
      {
        type: "object",
        additionalProperties: false,
        required: ["names"],
        properties: { names: { type: "array", items: { type: "string" } } },
      },
      async (input) =>
        ok({ content: [{ type: "text", text: JSON.stringify(input["names"]) }] }),
    );

    const result = await makeDispatcher(context, { definitions: [tool] }).dispatch(
      call("echo_names", { names: '["a","b"]' }),
    );

    expect(result.status).toBe("success");
    expect(firstText(result)).toBe('["a","b"]');
    expect(result.repairs).toEqual([
      { key: "names", kind: "json_string_array" },
    ]);
  });

  it("修复后仍非法时返回 RepairFailed 并带上修复记录", async () => {
    const context = await makeWorkspace();

    const tool = makeTool(
      "needs_extra",
      PermissionMode.ReadOnly,
      {
        type: "object",
        additionalProperties: false,
        required: ["names", "extra"],
        properties: {
          names: { type: "array", items: { type: "string" } },
          extra: { type: "string" },
        },
      },
      async () => ok({ content: [{ type: "text", text: "unused" }] }),
    );

    const result = await makeDispatcher(context, { definitions: [tool] }).dispatch(
      call("needs_extra", { names: '["a"]' }),
    );

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.RepairFailed);
    expect(result.repairs).toEqual([
      { key: "names", kind: "json_string_array" },
    ]);
    const issues = result.error?.details?.["issues"] as ToolValidationIssue[] | undefined;
    expect(issues?.some((issue) => issue.path === "extra")).toBe(true);
  });

  it("上报回调抛错时仍返回错误 JSON", async () => {
    const context = await makeWorkspace();

    const result = await makeDispatcher(context, {
      onInvalidToolCall: () => {
        throw new Error("reporter exploded");
      },
    }).dispatch(call("read_file", "{bad"));

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.InvalidArguments);
  });
});

describe("tooldispatch: 权限与 throw 层", () => {
  it("read_only 会话拒绝 reversible 工具", async () => {
    const context = await makeWorkspace();

    const result = await makeDispatcher(context, {
      permissionMode: PermissionMode.ReadOnly,
    }).dispatch(call("edit", {}, { payload: "*** Begin Patch\n*** End Patch" }));

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.PermissionDenied);
    expect(result.error?.details?.["required"]).toBe(EDIT_TOOL.permission);
    expect(result.error?.details?.["session"]).toBe(PermissionMode.ReadOnly);
    expect(firstText(result)).toContain("requires permission 'reversible'");
  });

  it("reversible 会话允许 reversible 工具", async () => {
    const context = await makeWorkspace();

    const tool = makeTool(
      "reversible_echo",
      PermissionMode.Reversible,
      { type: "object", additionalProperties: false, properties: {} },
      async () => ok({ content: [{ type: "text", text: "allowed" }] }),
    );

    const result = await makeDispatcher(context, {
      permissionMode: PermissionMode.Reversible,
      definitions: [tool],
    }).dispatch(call("reversible_echo", {}));

    expect(result.status).toBe("success");
    expect(firstText(result)).toBe("allowed");
  });

  it("执行器返回 err 时映射为 ExecutionFailed", async () => {
    const context = await makeWorkspace();

    const tool = makeTool(
      "always_fails",
      PermissionMode.ReadOnly,
      { type: "object", additionalProperties: false, properties: {} },
      async () => err(appError("TEST_FAILURE", "boom")),
    );

    const result = await makeDispatcher(context, { definitions: [tool] }).dispatch(
      call("always_fails", {}),
    );

    expect(result.status).toBe("error");
    expect(result.error?.reason).toBe(ToolErrorReason.ExecutionFailed);
    expect(result.error?.details?.["upstreamCode"]).toBe("TEST_FAILURE");
    expect(firstText(result)).toBe("ERROR: boom");
  });

  it("getContext 抛错时直接向调用方 reject", async () => {
    const dispatcher = createToolDispatcher({
      permissionMode: PermissionMode.Yolo,
      getContext: () => {
        throw new Error("no context");
      },
    });

    await expect(dispatcher.dispatch(call("read_file", { path: "a.txt" }))).rejects.toThrow(
      "no context",
    );
  });

  it("重复注册工具在构造时抛 ToolConfigError", async () => {
    const context = await makeWorkspace();
    const tool = makeTool(
      "dup_tool",
      PermissionMode.ReadOnly,
      { type: "object", additionalProperties: false, properties: {} },
      async () => ok({ content: [{ type: "text", text: "ok" }] }),
    );

    expect(() =>
      createToolDispatcher({
        definitions: [tool, tool],
        permissionMode: PermissionMode.Yolo,
        getContext: () => context,
      }),
    ).toThrow(ToolConfigError);
  });
});

describe("tooldispatch: 修复遥测与全局 sink 解耦", () => {
  it("dispatch 修复不调用 repair.ts 的全局 sink", async () => {
    const context = await makeWorkspace();
    await writeFile(join(context.workspaceRoot, "a.txt"), "hello\n");

    const sinkCalls: Array<{ tool: string; key: string; kind: string }> = [];
    setArgRepairSink((info) => sinkCalls.push(info));

    const result = await makeDispatcher(context).dispatch(
      call("read_file", { path: "[a.txt](http://a.txt)" }),
    );

    expect(result.status).toBe("success");
    expect(result.repairs).toEqual([
      { key: "path", kind: "autolink_path_unwrap" },
    ]);
    expect(sinkCalls).toHaveLength(0);
  });
});
