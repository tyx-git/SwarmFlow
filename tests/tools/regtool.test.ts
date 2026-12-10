import { describe, expect, it } from "vitest";

import { DEFAULT_LIMIT, MAX_LIMIT, PermissionMode } from "../../src/env.js";
import { executeAwaitEvent } from "../../src/tools/await_event.js";
import { executeBash } from "../../src/tools/bash.js";
import {
  ApplyPatch,
  AwaitEvent,
  Bash,
  ReadFile,
  SearchContext,
  TOOL_DEFINITIONS,
} from "../../src/tools/regtools.js";

describe("tool registry", () => {
  it("registers every tool in a stable order", () => {
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
      "read_file",
      "apply_patch",
      "bash",
      "search_context",
      "await_event",
    ]);
  });

  it("declares the minimum permission for each tool", () => {
    expect(ReadFile.permission).toBe(PermissionMode.ReadOnly);
    expect(SearchContext.permission).toBe(PermissionMode.ReadOnly);
    expect(AwaitEvent.permission).toBe(PermissionMode.ReadOnly);
    expect(ApplyPatch.permission).toBe(PermissionMode.Reversible);
    expect(Bash.permission).toBe(PermissionMode.Reversible);
  });

  it("gives every tool a description, an object schema and an executor", () => {
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.execute).toBe("function");
    }
  });

  it("describes apply_patch by usage, not by provenance", () => {
    expect(ApplyPatch.description.toLowerCase()).not.toContain("codex");
    expect(ApplyPatch.description).toContain("*** Add File: path");
    expect(ApplyPatch.description).toContain("*** End Patch");
  });

  it("keeps tool names unique", () => {
    const names = TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps the zero-argument apply_patch schema", () => {
    expect(ApplyPatch.inputSchema).toMatchObject({
      type: "object",
      properties: {},
      required: [],
    });
  });

  it("keeps the read_file path requirement and numeric bounds", () => {
    expect(ReadFile.inputSchema).toMatchObject({ type: "object", required: ["path"] });
    const properties = ReadFile.inputSchema["properties"] as Record<string, unknown>;
    expect(properties["path"]).toMatchObject({ type: "string", minLength: 1 });
    expect(properties["start_line"]).toMatchObject({ type: "integer", minimum: 1 });
    expect(properties["end_line"]).toMatchObject({ type: "integer", minimum: -1 });
  });

  it("registers bash with the same executor the module exports", () => {
    expect(Bash.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["command"],
    });
    const properties = Bash.inputSchema["properties"] as Record<string, unknown>;
    expect(properties["command"]).toMatchObject({
      type: "string",
      minLength: 1,
      pattern: "\\S",
    });
    expect(properties["background"]).toMatchObject({ type: "boolean" });
    expect(Bash.description).toContain("300-second deadline");
    expect(Bash.description).toContain("if ($?)");
    expect(Bash.execute).toBe(executeBash);
  });

  it("registers await_event with an optional target", () => {
    expect(AwaitEvent.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: [],
    });
    const properties = AwaitEvent.inputSchema["properties"] as Record<string, unknown>;
    expect(properties["target"]).toMatchObject({ type: "string", minLength: 1 });
    expect(AwaitEvent.description).toContain("No pending events.");
    expect(AwaitEvent.execute).toBe(executeAwaitEvent);
  });

  it("describes search_context by usage and bounds the limit", () => {
    expect(SearchContext.description).toContain("compressed context");
    expect(SearchContext.description.toLowerCase()).not.toContain("codex");
    expect(SearchContext.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["query"],
    });
    const properties = SearchContext.inputSchema["properties"] as Record<string, unknown>;
    expect(properties["query"]).toMatchObject({
      type: "string",
      minLength: 1,
      pattern: "\\S",
    });
    expect(properties["limit"]).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: MAX_LIMIT,
      description: expect.stringContaining(`default ${DEFAULT_LIMIT}`),
    });
  });
});
