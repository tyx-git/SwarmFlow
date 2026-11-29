import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { Config } from "../../src/config/loader.js";
import { loadTemplate, loadTemplates, validateTemplate } from "../../src/prompts/templates.js";
import { AGENT_ROLE_LABELS, AgentRole } from "../../src/session/subagent-settings.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeConfig(): Config {
  return new Config({
    providers: {
      openai: {
        base_url: "http://localhost:1234/v1",
        models: [{ id: "gpt-5.2", context_length: 128_000 }],
      },
    },
  });
}

describe("template type validation", () => {
  it("uses only the four canonical built-in role IDs", () => {
    const root = join(process.cwd(), "prompts", "templates");
    const names = readdirSync(root)
      .filter((name) => {
        try {
          return readFileSync(join(root, name, "agent.yaml"), "utf8").length > 0;
        } catch {
          return false;
        }
      })
      .sort();
    expect(names).toEqual(["queen", "reviewer", "scout", "worker"]);
    for (const name of names) {
      expect(validateTemplate(join(root, name))).toBeNull();
    }
    expect(AGENT_ROLE_LABELS).toEqual({
      [AgentRole.Queen]: "Queen",
      [AgentRole.Scout]: "Scout",
      [AgentRole.Worker]: "Worker",
      [AgentRole.Reviewer]: "Reviewer",
    });
  });

  it("keeps the Queen tool prompt focused on executable tools", () => {
    const toolsPrompt = readFileSync(
      join(process.cwd(), "prompts", "templates", "queen", "tools.md"),
      "utf-8",
    );

    expect(toolsPrompt).not.toContain("`show_context`");
    expect(toolsPrompt).not.toContain("`summarize_context`");
    expect(toolsPrompt).toContain("Never claim you cannot search before trying the available web tools");
    expect(toolsPrompt).toContain("Never put user questions in Queen's own handoff");
    // 便宜检查先行：Queen 的自查工具不得再被自我设限文案堵死。
    expect(toolsPrompt).toContain("a dispatch is a full sub-agent run and must be earned");
    expect(toolsPrompt).toContain("Do not inventory the whole repository in a single call");
    expect(toolsPrompt).toContain("do not redo an investigation a child already completed with evidence");
  });

  it("keeps role tool boundaries aligned with the four built-in templates", () => {
    const templates = loadTemplates(
      join(process.cwd(), "prompts", "templates"),
      makeConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      "openai:gpt-5.2",
    );
    const names = (role: string) => new Set((templates[role]?.tools ?? []).map((tool) => tool.name));
    expect(names("queen")).not.toContain("bash");
    for (const role of ["queen", "scout", "worker", "reviewer"]) {
      expect(names(role), role).toContain("web_search");
      expect(names(role), role).toContain("web_fetch");
    }
    for (const role of ["scout", "worker", "reviewer"]) {
      expect(names(role), role).toContain("bash");
    }
    expect(names("worker")).toContain("edit");
    for (const role of ["queen", "scout", "reviewer"]) {
      expect(names(role), role).not.toContain("edit");
    }
  });

  it("keeps shell-specific guidance injectable for every bash-bearing role", () => {
    const templates = loadTemplates(
      join(process.cwd(), "prompts", "templates"),
      makeConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      "openai:gpt-5.2",
    );
    for (const role of ["worker", "scout", "reviewer"]) {
      expect(templates[role]?.systemPrompt, role).toContain("{SHELL_NOTES}");
    }
    // Queen 没有 bash，不需要 shell 语法提示。
    expect(templates.queen?.systemPrompt).not.toContain("{SHELL_NOTES}");

    // Worker 子会话会被剥离 bash_background，提示词不得再承诺该工具。
    expect(templates.worker?.systemPrompt).not.toContain("bash_background");
  });

  it("keeps the four role prompts explicit about ownership and bounded handoffs", () => {
    const templates = loadTemplates(
      join(process.cwd(), "prompts", "templates"),
      makeConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      "openai:gpt-5.2",
    );

    expect(templates.queen?.systemPrompt).toContain("final technical decision");
    expect(templates.queen?.systemPrompt).toContain("Do not edit workspace files");
    expect(templates.scout?.systemPrompt).toContain("read-only investigation agent");
    expect(templates.worker?.systemPrompt).toContain("Never spawn, delegate to, or create another agent");
    expect(templates.reviewer?.systemPrompt).toContain("independent quality and safety reviewer");
    // Guard 与 Merger 已删除：安全面并入 Reviewer，汇总留在 Queen。
    expect(templates.reviewer?.systemPrompt).toContain("Check the safety surface");
    expect(templates.reviewer?.systemPrompt).toContain("A stray backup file is not a rollback strategy");
    expect(templates.reviewer?.systemPrompt).toContain("branch synthesis and the acceptance decision belong to Queen");
    expect(templates.queen?.systemPrompt).not.toContain("Use Merger");
    expect(templates.queen?.systemPrompt).not.toContain("Use Guard");
    expect(templates.queen?.systemPrompt).toContain("There is no synthesis node");

    // Queen 无 shell，必须把命令式验证派给 Scout，而不是直接停下。
    expect(templates.queen?.systemPrompt).toContain("A missing tool is a delegation trigger");
    expect(templates.queen?.systemPrompt).toContain("dispatch Scout with the exact command");
    expect(templates.queen?.systemPrompt).toContain("broad external or web research");
    expect(templates.queen?.systemPrompt).toContain("Queen has `web_search` and `web_fetch`");
    expect(templates.queen?.systemPrompt).toContain("Try the available web tools before claiming you cannot search");
    // 派遣纪律：一次有界只读调用能答的问题归 Queen，已报证据不重复检查。
    expect(templates.queen?.systemPrompt).toContain("One bounded call that answers a question beats a sub-agent run");
    expect(templates.queen?.systemPrompt).toContain("answers stay with Queen");
    expect(templates.queen?.systemPrompt).toContain("Cheapest sufficient actor first");
    expect(templates.queen?.systemPrompt).toContain("Do not re-run a settled check");
    expect(templates.queen?.systemPrompt).toContain("so it must be earned");
    expect(templates.queen?.systemPrompt).toContain("dispatch a child only for what those tools cannot reach");
    expect(templates.queen?.systemPrompt).toContain("never let a required check disappear silently");
    expect(templates.queen?.systemPrompt).toContain("root Queen handoff omits `open_questions`");
    expect(templates.queen?.systemPrompt).toContain("the final handoff is not a question channel");
    expect(templates.scout?.systemPrompt).toContain("Run read-only inspection, reproduction, test, and verification commands");
    expect(templates.scout?.systemPrompt).toContain('"open_questions"');
    expect(templates.worker?.systemPrompt).toContain('"open_questions"');
    expect(templates.scout?.systemPrompt).toContain("For web research");
    expect(templates.worker?.systemPrompt).toContain("`web_search` / `web_fetch`");
    expect(templates.reviewer?.systemPrompt).toContain("Safety verdict");

    for (const role of ["queen", "scout", "reviewer", "worker"]) {
      expect(templates[role]?.systemPrompt).toContain("Context Boundary");
      expect(templates[role]?.systemPrompt).toContain("swarmflow-handoff");
    }
    expect(templates.worker?.systemPrompt).toContain("swarmflow-handoff");
  });

  it("starts Worker from the packet instead of rediscovering it", () => {
    const templates = loadTemplates(
      join(process.cwd(), "prompts", "templates"),
      makeConfig(),
      undefined,
      undefined,
      undefined,
      undefined,
      "openai:gpt-5.2",
    );
    const worker = templates.worker?.systemPrompt ?? "";
    expect(worker).toContain("Start from the packet");
    expect(worker).toContain("Never search for a file or symbol the packet tells you to create");
    expect(worker).toContain("If two read-only calls in a row opened no packet path");
    expect(worker).toContain("`git status --short` once before your first edit");
    expect(worker).toContain("report the gap in `open_questions`");
    const workerTools = readFileSync(join(process.cwd(), "prompts", "templates", "worker", "tools.md"), "utf-8");
    expect(workerTools).toContain("For a path the packet labels `create`, do not read it first");
    expect(workerTools).toContain("a single-file change with one check is one step");
    const queen = templates.queen?.systemPrompt ?? "";
    expect(queen).toContain("never send a child to search for a file that does not exist yet");
    expect(queen).toContain("Every path in the packet is absolute and labeled");
    const queenTools = readFileSync(join(process.cwd(), "prompts", "templates", "queen", "tools.md"), "utf-8");
    expect(queenTools).toContain("each labeled `create` (not yet existing) or `modify`");
  });

  it("rejects templates without type: agent", () => {
    const dir = makeTempDir("swarmflow-template-type-missing-");
    try {
      writeFileSync(
        join(dir, "agent.yaml"),
        [
          "name: bad-template",
          "system_prompt: hello",
          "",
        ].join("\n"),
        "utf-8",
      );

      const err = validateTemplate(dir);
      expect(err).toContain("type: agent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects templates with non-agent type", () => {
    const dir = makeTempDir("swarmflow-template-type-invalid-");
    try {
      writeFileSync(
        join(dir, "agent.yaml"),
        [
          "type: worker",
          "name: bad-template",
          "system_prompt: hello",
          "",
        ].join("\n"),
        "utf-8",
      );

      const err = validateTemplate(dir);
      expect(err).toMatch(/Invalid template type|无效的模板类型/);
      expect(err).toContain("agent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects removed write tools with a migration hint", () => {
    const dir = makeTempDir("swarmflow-template-removed-tool-");
    try {
      writeFileSync(
        join(dir, "agent.yaml"),
        [
          "type: agent",
          "name: legacy-template",
          "system_prompt: hello",
          "tools: [edit_file]",
          "max_tool_rounds: 100",
          "",
        ].join("\n"),
        "utf-8",
      );

      const err = validateTemplate(dir);
      expect(err).toContain("已移除");
      expect(err).toContain("edit");
      expect(err).toContain("*** Begin Patch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts valid type and can load the template", () => {
    const dir = makeTempDir("swarmflow-template-type-valid-");
    try {
      writeFileSync(
        join(dir, "agent.yaml"),
        [
          "type: agent",
          "name: good-template",
          "system_prompt: hello",
          "tool_tier: read_only",
          "max_tool_rounds: 100",
          "",
        ].join("\n"),
        "utf-8",
      );

      expect(validateTemplate(dir)).toBeNull();
      const agent = loadTemplate(dir, makeConfig());
      expect(agent.name).toBe("good-template");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses fallbackModel only when a template has no explicit model", () => {
    const dir = makeTempDir("swarmflow-template-fallback-model-");
    try {
      writeFileSync(
        join(dir, "agent.yaml"),
        [
          "type: agent",
          "name: fallback-template",
          "system_prompt: hello",
          "tool_tier: read_only",
          "max_tool_rounds: 100",
          "",
        ].join("\n"),
        "utf-8",
      );
      const cfg = new Config({
        providers: {
          openai: {
            base_url: "http://localhost:1234/v1",
            models: [{ id: "gpt-5.2", context_length: 128_000 }],
          },
          deepseek: {
            base_url: "http://localhost:1234/v1",
            models: [{ id: "deepseek-chat", context_length: 128_000 }],
          },
        },
      });

      const agent = loadTemplate(dir, cfg, undefined, undefined, undefined, "deepseek:deepseek-chat");
      expect(agent.modelConfig.name).toBe("deepseek:deepseek-chat");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps an explicit template model ahead of fallbackModel", () => {
    const dir = makeTempDir("swarmflow-template-explicit-model-");
    try {
      writeFileSync(
        join(dir, "agent.yaml"),
        [
          "type: agent",
          "name: explicit-template",
          "model: 'openai:gpt-5.2'",
          "system_prompt: hello",
          "tool_tier: read_only",
          "max_tool_rounds: 100",
          "",
        ].join("\n"),
        "utf-8",
      );
      const cfg = new Config({
        providers: {
          openai: {
            base_url: "http://localhost:1234/v1",
            models: [{ id: "gpt-5.2", context_length: 128_000 }],
          },
          deepseek: {
            base_url: "http://localhost:1234/v1",
            models: [{ id: "deepseek-chat", context_length: 128_000 }],
          },
        },
      });

      const agent = loadTemplate(dir, cfg, undefined, undefined, undefined, "deepseek:deepseek-chat");
      expect(agent.modelConfig.name).toBe("openai:gpt-5.2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects max_tool_rounds below 100", () => {
    const dir = makeTempDir("swarmflow-template-rounds-low-");
    try {
      writeFileSync(
        join(dir, "agent.yaml"),
        [
          "type: agent",
          "name: bad-rounds",
          "system_prompt: hello",
          "tool_tier: read_only",
          "max_tool_rounds: 15",
          "",
        ].join("\n"),
        "utf-8",
      );

      const err = validateTemplate(dir);
      expect(err).toContain("max_tool_rounds");
      expect(err).toContain(">= 100");
      expect(() => loadTemplate(dir, makeConfig())).toThrow(/max_tool_rounds/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
