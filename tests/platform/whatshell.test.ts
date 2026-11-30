import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildChildEnv,
  buildInvocation,
  detectTerminal,
  type Terminal,
} from "../../src/platform/whatshell.js";

const BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

function existsFrom(paths: readonly string[]): (candidate: string) => boolean {
  const set = new Set(paths);
  return (candidate) => set.has(candidate);
}

describe("detectTerminal — windows", () => {
  it("prefers the bash the process was launched from (MSYSTEM + SHELL)", () => {
    const terminal = detectTerminal(
      { MSYSTEM: "MINGW64", SHELL: BASH, PATH: "" },
      "win32",
      existsFrom([BASH]),
    );
    expect(terminal).toEqual({ kind: "bash", path: BASH, isPowerShell: false });
  });

  it("derives Git Bash from git.exe on PATH", () => {
    const gitDir = "C:\\Program Files\\Git\\cmd";
    const bashPath = join("C:\\Program Files\\Git", "bin", "bash.exe");
    const terminal = detectTerminal(
      { PATH: gitDir },
      "win32",
      existsFrom([join(gitDir, "git.exe"), bashPath]),
    );
    expect(terminal).toEqual({ kind: "bash", path: bashPath, isPowerShell: false });
  });

  it("falls back to the standard Git for Windows install directory", () => {
    const terminal = detectTerminal(
      { PATH: "", ProgramFiles: "C:\\Program Files" },
      "win32",
      existsFrom(["C:\\Program Files\\Git\\bin\\bash.exe"]),
    );
    expect(terminal?.kind).toBe("bash");
  });

  it("matches pwsh and powershell case-insensitively on PATH", () => {
    const pwshDir = "C:\\Program Files\\PowerShell\\7";
    const pwshPath = join(pwshDir, "pwsh.exe");
    expect(detectTerminal({ PATH: pwshDir }, "win32", existsFrom([pwshPath]))).toEqual({
      kind: "pwsh",
      path: pwshPath,
      isPowerShell: true,
    });

    const psDir = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0";
    const psPath = join(psDir, "powershell.exe");
    expect(detectTerminal({ PATH: psDir }, "win32", existsFrom([psPath]))).toEqual({
      kind: "powershell",
      path: psPath,
      isPowerShell: true,
    });
  });

  it("falls back to System32 Windows PowerShell", () => {
    const terminal = detectTerminal(
      { PATH: "", SystemRoot: "C:\\Windows" },
      "win32",
      existsFrom([POWERSHELL]),
    );
    expect(terminal).toEqual({ kind: "powershell", path: POWERSHELL, isPowerShell: true });
  });

  it("returns null when no shell exists", () => {
    expect(detectTerminal({ PATH: "" }, "win32", () => false)).toBeNull();
  });
});

describe("detectTerminal — posix", () => {
  it("prefers bash candidates in order", () => {
    expect(detectTerminal({ PATH: "" }, "linux", existsFrom(["/usr/bin/bash"]))).toEqual({
      kind: "bash",
      path: "/usr/bin/bash",
      isPowerShell: false,
    });
  });

  it("falls back to /bin/sh when bash is missing", () => {
    expect(detectTerminal({ PATH: "" }, "linux", existsFrom(["/bin/sh"]))).toEqual({
      kind: "sh",
      path: "/bin/sh",
      isPowerShell: false,
    });
  });
});

describe("buildInvocation", () => {
  const bash: Terminal = { kind: "bash", path: BASH, isPowerShell: false };
  const pwsh: Terminal = { kind: "pwsh", path: PWSH, isPowerShell: true };

  it("wraps bash commands with -c", () => {
    expect(buildInvocation(bash, "echo hi")).toEqual({
      command: BASH,
      args: ["-c", "echo hi"],
    });
  });

  it("forces UTF-8 output and forwards the exit code for PowerShell commands", () => {
    expect(buildInvocation(pwsh, "Get-Date")).toEqual({
      command: PWSH,
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); Get-Date; exit $LASTEXITCODE",
      ],
    });
  });

  it("does not prefix a leading using/param statement", () => {
    expect(buildInvocation(pwsh, "using namespace System").args.at(-1)).toBe(
      "using namespace System",
    );
  });
});

describe("buildChildEnv", () => {
  const bash: Terminal = { kind: "bash", path: BASH, isPowerShell: false };
  const pwsh: Terminal = { kind: "pwsh", path: PWSH, isPowerShell: true };

  it("drops secrets and keeps the allowlisted variables", () => {
    const env = buildChildEnv(bash, {
      PATH: "C:\\Windows",
      HOME: "C:\\Users\\me",
      LC_ALL: "C.UTF-8",
      OPENAI_API_KEY: "secret",
    });
    expect(env["PATH"]).toBe("C:\\Windows");
    expect(env["HOME"]).toBe("C:\\Users\\me");
    expect(env["LC_ALL"]).toBe("C.UTF-8");
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
  });

  it("keeps PowerShell module path only for PowerShell", () => {
    const source = { PATH: "C:\\Windows", PSModulePath: "C:\\Modules" };
    expect(buildChildEnv(pwsh, source)["PSModulePath"]).toBe("C:\\Modules");
    expect(buildChildEnv(bash, source)["PSModulePath"]).toBeUndefined();
  });
});
