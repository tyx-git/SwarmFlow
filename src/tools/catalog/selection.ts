/**
 * agent.yaml 的工具选择解析。
 *
 * 模板只声明"要哪些工具"（tool_tier 或 tools 包/名称），这里把它解析成
 * ToolDef 列表；提示文案与模板加载本身留在 prompts 模块。
 */

import type { ToolDef } from "../../providers/index.js";
import type { MCPClientManager } from "../../mcp/index.js";
import { BASIC_TOOLS, BASIC_TOOLS_MAP } from "./definitions.js";
import { SystemError } from "../../lib/index.js";

/**
 * 工具包 — 相关工具的命名组。
 * 用于 agent.yaml 的 `tools` 字段：`tools: [read, shell, util]`
 * 工具包名称和单独工具名称可以自由混合。
 */
export const TOOL_PACKS: Record<string, string[]> = {
  read: ["read_file", "list_dir", "glob", "grep", "find_symbol", "jq"],
  edit: ["edit"],
  shell: ["bash", "bash_background", "kill_shell"],
  util: ["time", "web_search", "web_fetch"],
};

const REMOVED_TOOLS = new Set(["edit_file", "write_file"]);

/** 旧写工具已删除：给出迁移方向，而不是模糊的“未知工具”。 */
function removedToolMessage(name: string): string | null {
  if (!REMOVED_TOOLS.has(name)) return null;
  return `工具 '${name}' 已移除；请改用 'edit'，补丁写在 assistant 正文的 '*** Begin Patch' 块中。`;
}

export type ToolTier = "read_only" | "reversible" | "all";

/** 将 tool_tier 映射到该层级暴露的工具名称。 */
export const TOOL_TIER_TOOLS: Record<ToolTier, string[]> = {
  read_only: [...TOOL_PACKS.read, ...TOOL_PACKS.util],
  reversible: [...TOOL_PACKS.read, ...TOOL_PACKS.edit, ...TOOL_PACKS.shell, ...TOOL_PACKS.util],
  all: "all" as unknown as string[], // sentinel — handled specially
};

/**
 * 从 agent spec 中解析 tool_tier。无效值抛出异常。
 * 如果未指定则返回 null（调用方应回退到 `tools` 列表）。
 */
export function resolveToolTier(spec: Record<string, unknown>): ToolTier | null {
  const raw = spec["tool_tier"];
  if (raw === undefined) return null;
  if (raw === "read_only" || raw === "reversible" || raw === "all") return raw;
  throw new SystemError(
    `无效的 tool_tier '${String(raw)}'。必须是以下之一：${Object.keys(TOOL_TIER_TOOLS).join(", ")}`,
  );
}

/**
 * 将工具规格数组（工具包名称和/或单独工具名称）
 * 展开为去重后的单独工具名称列表。
 */
function expandToolSpecs(specs: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const spec of specs) {
    const packTools = TOOL_PACKS[spec];
    if (packTools) {
      for (const tool of packTools) {
        if (!seen.has(tool)) {
          seen.add(tool);
          result.push(tool);
        }
      }
    } else {
      if (!seen.has(spec)) {
        seen.add(spec);
        result.push(spec);
      }
    }
  }
  return result;
}

/**
 * 校验 agent spec 的 tool_tier / tools 字段。
 * 返回错误消息，合法时返回 null。
 */
export function validateTemplateTools(spec: Record<string, unknown>): string | null {
  const tierSpec = spec["tool_tier"];
  if (tierSpec !== undefined) {
    if (typeof tierSpec !== "string" || !(tierSpec in TOOL_TIER_TOOLS)) {
      const valid = Object.keys(TOOL_TIER_TOOLS).join(", ");
      return `无效的 tool_tier '${String(tierSpec)}'。必须是以下之一：${valid}`;
    }
  }

  const toolsSpec = spec["tools"];
  if (toolsSpec != null && toolsSpec !== "all" && !Array.isArray(toolsSpec)) {
    return `无效的 tools 规格：必须是 "all"、工具/包名称列表或省略`;
  }
  if (Array.isArray(toolsSpec)) {
    for (const entry of toolsSpec) {
      if (typeof entry !== "string") {
        return `无效的 tools 条目：期望字符串，得到 ${typeof entry}`;
      }
      const removed = removedToolMessage(entry);
      if (removed) return removed;
      if (!TOOL_PACKS[entry] && !BASIC_TOOLS_MAP[entry]) {
        return `未知的工具或包 '${entry}'。可用工具：${Object.keys(BASIC_TOOLS_MAP).join(", ")}；包：${Object.keys(TOOL_PACKS).join(", ")}`;
      }
    }
  }

  if (tierSpec === undefined && toolsSpec == null) {
    return `agent.yaml 必须指定 'tool_tier'（首选）或 'tools'`;
  }
  return null;
}

/**
 * 解析 `tools` 字段为 ToolDef 对象列表。
 *
 * - `"all"` => 所有内置工具
 * - 包/工具名称列表 => 展开包，从 BASIC_TOOLS_MAP 解析每个
 * - 缺失 / null => 空列表（自定义模板通过 resolveToolNames 获取默认值）
 */
export function resolveTools(spec: Record<string, unknown>): ToolDef[] {
  // 主要方式：tool_tier（swarmflow 风格）。无效值抛出异常。
  const tier = resolveToolTier(spec);
  if (tier !== null) {
    if (tier === "all") return [...BASIC_TOOLS];
    const resolved: ToolDef[] = [];
    for (const name of TOOL_TIER_TOOLS[tier]) {
      const tool = BASIC_TOOLS_MAP[name];
      if (tool) resolved.push(tool);
    }
    return resolved;
  }

  // 回退：显式工具列表（自定义模板的向后兼容）
  const toolsSpec = spec["tools"];
  if (toolsSpec == null) return [];

  if (toolsSpec === "all") {
    return [...BASIC_TOOLS];
  }

  if (Array.isArray(toolsSpec)) {
    const toolNames = expandToolSpecs(toolsSpec as string[]);
    const resolved: ToolDef[] = [];
    for (const name of toolNames) {
      const removed = removedToolMessage(name);
      if (removed) throw new SystemError(removed);
      const tool = BASIC_TOOLS_MAP[name];
      if (!tool) {
        throw new SystemError(
          `未知工具 '${name}'。可用：${Object.keys(BASIC_TOOLS_MAP).join(", ")}，包：${Object.keys(TOOL_PACKS).join(", ")}`,
        );
      }
      resolved.push(tool);
    }
    return resolved;
  }

  throw new SystemError(`无效的 tools 规格：${JSON.stringify(toolsSpec)}`);
}

/**
 * 解析 `mcp_tools` 字段为 MCP ToolDef 对象。
 */
export function resolveMcpTools(
  spec: Record<string, unknown>,
  mcpManager?: MCPClientManager,
): ToolDef[] {
  if (!mcpManager) return [];

  const mcpSpec = spec["mcp_tools"];
  if (!mcpSpec || mcpSpec === "none") return [];

  if (mcpSpec === "all") {
    return mcpManager.getAllTools();
  }

  if (Array.isArray(mcpSpec)) {
    const tools: ToolDef[] = [];
    for (const serverName of mcpSpec) {
      const serverTools = mcpManager.getToolsForServer(serverName as string);
      if (serverTools.length === 0) {
        console.warn(
          `MCP 服务器 '${serverName}' 没有工具或未连接`,
        );
      }
      tools.push(...serverTools);
    }
    return tools;
  }

  return [];
}
