import { describe, expect, it } from "vitest";

import { BASH_TOOL } from "../../src/tools/bash.js";
import { EDIT_TOOL, READ_FILE_TOOL, TOOL_DEFINITIONS } from "../../src/tools/regtool.js";

describe("tool registry", () => {
  it("registers every tool in a stable order", () => {
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual(["read_file", "edit", "bash"]);
  });

  it("gives every tool a description, an object schema and an executor", () => {
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.execute).toBe("function");
    }
  });

  it("describes edit by usage, not by provenance", () => {
    expect(EDIT_TOOL.description.toLowerCase()).not.toContain("codex");
    expect(EDIT_TOOL.description).toContain("*** Add File: path");
    expect(EDIT_TOOL.description).toContain("*** End Patch");
  });

  it("keeps tool names unique", () => {
    const names = TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps the zero-argument edit schema", () => {
    expect(EDIT_TOOL.inputSchema).toMatchObject({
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
});
