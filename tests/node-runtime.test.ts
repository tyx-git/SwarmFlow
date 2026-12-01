import { strict as assert } from "node:assert";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Keep the pre-refactor runtime API explicit: deriving this from the current source
// would let a dropped or renamed public export silently change the expectation.
const ROOT_API_EXPORTS = [
  "ASK_TOOL", "AWAIT_EVENT_TOOL", "Agent", "BASIC_TOOLS", "BASIC_TOOLS_MAP", "BaseProvider",
  "CHECK_STATUS_TOOL", "COMPACT_MARKER_ROLE", "CONTEXT_ID_KEY", "CommandRegistry", "Config",
  "ConsoleProgress", "FIND_SYMBOL", "HOME_DIR", "JQ", "KILL_AGENT_TOOL", "MAX_NETWORK_RETRIES",
  "NO_REPLY_MARKER", "ProgressReporter", "ProviderResponse", "SPAWN_TOOL", "Session", "SessionStore",
  "ToolResult", "Usage", "VERSION", "assembleSystemPrompt", "buildDefaultRegistry", "combine",
  "computeRetryDelay", "context", "executeTool", "fetchModelsFromServer", "getBundledAssetsDir",
  "getContextLength", "getDotenvKey", "getMultimodalSupport", "getWebSearchSupport", "injectContextIdTag",
  "isCompactMarker", "isNoReply", "isRetryableNetworkError", "loadDotenv", "loadMcpServers", "loadSkills",
  "loadTemplate", "loadTemplates", "mergeConsecutiveSameRole", "processFileAttachments", "prompt",
  "registerSkillCommands", "resolveAssetPaths", "resolveDotenvRef", "resolveSkillContent", "retrySleep",
  "scanCandidates", "setDotenvKey", "toolFindSymbol", "toolJq", "unsetDotenvKey",
];

const MODULE_API_EXPORTS = [
  ["agents", "Agent"],
  ["attachments", "processFileAttachments"],
  ["auth", "ensureFreshToken"],
  ["browser-preview", "launchDesignHelper"],
  ["cli", "maybeHandleResumeFlag"],
  ["commands", "CommandRegistry"],
  ["config", "Config"],
  ["context", "projectToApiMessages"],
  ["documents", "loadProjectedDocumentView"],
  ["hooks", "HookRuntime"],
  ["lib", "parseJsonc"],
  ["logging", "ProgressReporter"],
  ["mcp", "MCPClientManager"],
  ["models", "fetchModelsFromServer"],
  ["permissions", "PermissionAdvisor"],
  ["platform", "applySystemProxyToEnv"],
  ["prompts", "assembleSystemPrompt"],
  ["providers", "BaseProvider"],
  ["security", "safePath"],
  ["session", "Session"],
  ["skills", "resolveSkillContent"],
  ["storage", "SessionStore"],
  ["tasks", "TaskStore"],
  ["tools", "asyncRunToolLoop"],
  ["ui", "createUiText"],
] as const;

async function runNode(args: string[]): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const outputDir = mkdtempSync(join(tmpdir(), "swarmflow-node-runtime-"));
  const stdoutPath = join(outputDir, "stdout.txt");
  const stderrPath = join(outputDir, "stderr.txt");
  const stdoutFd = openSync(stdoutPath, "w");
  const stderrFd = openSync(stderrPath, "w");
  try {
    // File descriptors avoid piped stdio, which the Windows workspace sandbox
    // does not support. Every call still starts a fresh Node/ESM module graph.
    const child = spawn(process.execPath, ["--import", "tsx", ...args], {
      cwd: projectRoot,
      stdio: ["ignore", stdoutFd, stderrFd],
      windowsHide: true,
      timeout: 30_000,
    });
    const [exitCode, signal] = await once(child, "close") as [number | null, NodeJS.Signals | null];
    return {
      exitCode,
      signal,
      stdout: readFileSync(stdoutPath, "utf8"),
      stderr: readFileSync(stderrPath, "utf8"),
    };
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
    rmSync(outputDir, { recursive: true, force: true });
  }
}

test("CLI can start under Node.js", async () => {
  const result = await runNode(["src/cli.ts", "--version"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.signal, null, result.stderr);
  const pkg = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as { version: string };
  assert.equal(result.stdout.trim(), pkg.version);
});

test("root API imports cold with the same public names and module instances", async () => {
  const rootUrl = pathToFileURL(join(projectRoot, "src", "index.ts")).href;
  const script = `
    import { strict as assert } from "node:assert";
    import { readFileSync } from "node:fs";
    const api = await import(${JSON.stringify(rootUrl)});
    assert.deepEqual(Object.keys(api).sort(), ${JSON.stringify(ROOT_API_EXPORTS)});
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.equal(api.VERSION, pkg.version);
    assert.equal(api.HOME_DIR, ".swarmflow");
    assert.equal(api.NO_REPLY_MARKER, "<NO_REPLY>");
    assert.equal(api.SPAWN_TOOL.name, "spawn");
    assert.equal(api.ASK_TOOL.name, "ask");
    assert.equal(api.BASIC_TOOLS_MAP.read_file.name, "read_file");
    const rejected = api.ToolResult.error("rejected");
    assert.equal(rejected.content, "rejected");
    assert.equal(rejected.isError, true);
    for (const [moduleName, exportName] of ${JSON.stringify(MODULE_API_EXPORTS)}) {
      const moduleApi = await import(new URL("./" + moduleName + "/index.ts", ${JSON.stringify(rootUrl)}));
      if (Object.hasOwn(api, exportName)) {
        assert.equal(api[exportName], moduleApi[exportName], moduleName + "." + exportName);
      }
    }
  `;
  const result = await runNode(["--input-type=module", "--eval", script]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.signal, null, result.stderr);
});

test("all 25 module barrels import in independent cold processes", { concurrency: 4 }, async (t) => {
  const moduleNames = readdirSync(join(projectRoot, "src"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(moduleNames, MODULE_API_EXPORTS.map(([name]) => name));

  await Promise.all(MODULE_API_EXPORTS.map(([moduleName, exportName]) => t.test(moduleName, async () => {
    const moduleUrl = pathToFileURL(join(projectRoot, "src", moduleName, "index.ts")).href;
    const script = `
      import { strict as assert } from "node:assert";
      const api = await import(${JSON.stringify(moduleUrl)});
      assert.equal(typeof api[${JSON.stringify(exportName)}], "function", ${JSON.stringify(moduleName + "." + exportName)});
    `;
    const result = await runNode(["--input-type=module", "--eval", script]);
    assert.equal(result.exitCode, 0, moduleName + ": " + result.stderr);
    assert.equal(result.signal, null, moduleName + ": " + result.stderr);
  })));
});
