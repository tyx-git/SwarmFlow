import { describe, expect, it } from "vitest";

import { PermissionMode } from "../../src/env.js";
import { BASH_TOOL } from "../../src/tools/bash.js";
import {
  APPLY_PATCH_TOOL,
  READ_FILE_TOOL,
  SEARCH_CONTEXT_TOOL,
  TOOL_DEFINITIONS,
} from "../../src/tools/regtools.js";

describe("tool registry", () => {
  it("registers every tool in a stable order", () => {
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
      "read_file",
      "apply_patch",
      "bash",
      "search_context",
    ]);
  });

  it("declares the minimum permission for each tool", () => {
    expect(READ_FILE_TOOL.permission).toBe(PermissionMode.ReadOnly);
    expect(SEARCH_CONTEXT_TOOL.permission).toBe(PermissionMode.ReadOnly);
    expect(APPLY_PATCH_TOOL.permission).toBe(PermissionMode.Reversible);
    expect(BASH_TOOL.permission).toBe(PermissionMode.Reversible);
  });

  it("gives every tool a description, an object schema and an executor", () => {
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.execute).toBe("function");
    }
  });

  it("describes apply_patch by usage, not by provenance", () => {
    expect(APPLY_PATCH_TOOL.description.toLowerCase()).not.toContain("codex");
    expect(APPLY_PATCH_TOOL.description).toContain("*** Add File: path");
    expect(APPLY_PATCH_TOOL.description).toContain("*** End Patch");
  });

  it("keeps tool names unique", () => {
    const names = TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps the zero-argument apply_patch schema", () => {
    expect(APPLY_PATCH_TOOL.inputSchema).toMatchObject({
      type: "object",
      properties: {},
      required: [],
    });
  });

  it("keeps the read_file path requirement", () => {
    expect(READ_FILE_TOOL.inputSchema).toMatchObject({ type: "object", required: ["path"] });
  });

  it("keeps the bash command requirement and no extra arguments", () => {
    expect(BASH_TOOL.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["command"],
    });
    expect(BASH_TOOL.inputSchema["properties"]).toEqual({
      command: expect.objectContaining({ type: "string" }),
    });
    expect(BASH_TOOL.description).toContain("600 seconds");
    expect(typeof BASH_TOOL.execute).toBe("function");
  });

  it("describes search_context by usage and bounds the limit", () => {
    expect(SEARCH_CONTEXT_TOOL.description).toContain("compressed context");
    expect(SEARCH_CONTEXT_TOOL.description.toLowerCase()).not.toContain("codex");
    expect(SEARCH_CONTEXT_TOOL.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["query"],
    });
    const properties = SEARCH_CONTEXT_TOOL.inputSchema["properties"] as Record<string, unknown>;
    expect(properties["limit"]).toMatchObject({ type: "integer", minimum: 1, maximum: 50 });
    expect(typeof SEARCH_CONTEXT_TOOL.execute).toBe("function");
  });
});
