import { strict as assert } from "node:assert";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("CLI can start under Node.js", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--version"], {
    cwd: projectRoot,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });

  const [exitCode] = await once(child, "close") as [number | null];
  assert.equal(exitCode, 0, stderr);
  assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/);
});
