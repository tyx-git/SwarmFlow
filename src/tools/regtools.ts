// 模型可调用工具的注册表：这里只放 ToolDefinition（名称、描述、schema、执行器引用），
// 执行逻辑留在各自模块，便于一处查看"有哪些工具、对模型怎么描述"。

import { DEFAULT_LIMIT, MAX_LIMIT, PermissionMode, READ_MAX_LINES } from "../env.js";
import { executeApplyPatch, type ApplyPatchInput } from "./apply_patch.js";
import { executeAwaitEvent, type AwaitEventInput } from "./await_event.js";
import { executeBash, type BashInput } from "./bash.js";
import { executeReadFile, type ReadFileInput } from "./read_file.js";
import {
  executeSearchContext,
  type SearchContextInput,
} from "./search_context.js";
import { BEGIN_PATCH_MARKER, END_PATCH_MARKER } from "./share/patches/index.js";
import type { ToolDefinition } from "./share/types.js";

export const ReadFile: ToolDefinition<ReadFileInput> = {
  name: "read_file",
  permission: PermissionMode.ReadOnly,
  description:
    "Read a text file by line window (max 50 MB). Each call returns at most 2000 lines and " +
    "160,000 characters; lines longer than 5000 chars are truncated unless max_line_chars is " +
    "raised. Ranges are inclusive; end_line=-1 reads to EOF. Use tail_lines for the newest N " +
    "lines. Every returned line is prefixed with its line number (e.g. `12| ...`); the first " +
    "line shows the file path and line range. Image files " +
    "(max 20 MB) are returned as image content blocks. PDF/DOCX/XLSX projection is not implemented " +
    "yet.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: {
        type: "string",
        minLength: 1,
        description: "File path, absolute or relative to the workspace root.",
      },
      start_line: {
        type: "integer",
        minimum: 1,
        description: "First line to read (1-based). Defaults to 1. Use this instead of 'offset'.",
      },
      end_line: {
        type: "integer",
        minimum: -1,
        description: "Last line to read (inclusive). -1 reads to EOF. Prefer start_line + limit for paging.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        description: "Number of lines to read starting at start_line. Ignored when end_line is provided.",
      },
      max_line_chars: {
        type: "integer",
        minimum: 1,
        description: "Per-line character cap; defaults to 5000 and is clamped to at least 80.",
      },
      tail_lines: {
        type: "integer",
        minimum: 1,
        maximum: READ_MAX_LINES,
        description: "Return the newest N lines; overrides start_line/end_line/limit.",
      },
    },
  },
  execute: executeReadFile,
};

export const ApplyPatch: ToolDefinition<ApplyPatchInput> = {
  name: "apply_patch",
  permission: PermissionMode.Reversible,
  description:
    "Apply a file patch. Call this tool with no arguments and put the raw patch text in the same " +
    `assistant message between '${BEGIN_PATCH_MARKER}' and '${END_PATCH_MARKER}'; never put it in JSON arguments.\n\n` +
    "Patch markers:\n" +
    "- '*** Add File: path' creates or overwrites the file, creating missing parent directories; the " +
    "following '+' lines are its contents, and the file always ends with a newline.\n" +
    "- '*** Delete File: path' deletes an existing file; directories are rejected.\n" +
    "- '*** Update File: path' edits an existing file; an optional '*** Move to: path' moves it after " +
    "the chunks are applied.\n" +
    "- '@@' or '@@ anchor' starts a chunk; context lines start with one space, removed lines with '-', " +
    "added lines with '+'.\n" +
    "- '*** End of File' marks the last chunk as reaching the end of the file.\n\n" +
    "Semantics: a chunk with only '+' lines appends to the end of the file. Chunks apply in order; if a " +
    "later hunk fails, earlier changes stay applied and are listed in the result. Each path may appear " +
    "in only one file hunk. Existing files larger than 50 MB or binary files are rejected.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  execute: executeApplyPatch,
};

export const Bash: ToolDefinition<BashInput> = {
  name: "bash",
  permission: PermissionMode.Reversible,
  description:
    "Run a shell command in the workspace root and return its stdout, stderr and exit code. " +
    "Commands run through the detected shell (Git Bash when available on Windows, otherwise " +
    "PowerShell; bash/sh on POSIX); Windows PowerShell 5.1 does not support '&&', so chain " +
    "commands with 'cmd1; if ($?) { cmd2 }'. The command result is the tool result: a non-zero " +
    "exit code, a signal kill and a deadline hit are all failures that still return the captured " +
    "output. The call returns as soon as the command exits; a command still running at the " +
    "300-second deadline is killed. Set background=true to start a long-running command instead: " +
    "the call returns immediately with a shell id, pid, log path and the exact command that stops " +
    "it, one background command runs at a time, and await_event() collects its result (killed " +
    "after three hours).",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: {
        type: "string",
        minLength: 1,
        pattern: "\\S",
        description: "Shell command to execute in the workspace root.",
      },
      background: {
        type: "boolean",
        description:
          "Start the command in the background and return immediately instead of waiting for it.",
      },
    },
  },
  execute: executeBash,
};

export const SearchContext: ToolDefinition<SearchContextInput> = {
  name: "search_context",
  permission: PermissionMode.ReadOnly,
  description:
    "Search this session's compressed context history (compression summaries and archived conversation " +
    "entries) for a keyword or phrase. Use it when a detail may have been folded away by context " +
    "compression; it does not search the currently visible conversation. Returns ranked excerpts with " +
    "block ids, turns and archive paths.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: {
        type: "string",
        minLength: 1,
        pattern: "\\S",
        description: "Keyword or phrase to search for.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        description: `Maximum number of matches (default ${DEFAULT_LIMIT}).`,
      },
    },
  },
  execute: executeSearchContext,
};

export const AwaitEvent: ToolDefinition<AwaitEventInput> = {
  name: "await_event",
  permission: PermissionMode.ReadOnly,
  description:
    "Wait for a tracked background job to finish and return its output and exit code. Call it with " +
    "no target to wait for the running shell (or to collect the oldest finished one); pass a shell " +
    "id to wait for that one. It returns immediately with 'No pending events.' when there is " +
    "nothing to wait for, and each finished job can be collected only once.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      target: {
        type: "string",
        minLength: 1,
        description: "Shell id to wait for (from a previous background=true call).",
      },
    },
  },
  execute: executeAwaitEvent,
};

export const TOOL_DEFINITIONS = [ReadFile, ApplyPatch, Bash, SearchContext, AwaitEvent] as const;
