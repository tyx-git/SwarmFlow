import { describe, expect, it } from "vitest";

import {
  appError,
  DataCode,
  err,
  failure,
  isToolsFailure,
  isToolsSuccess,
  ok,
  SystemError,
  SystemCode,
  ToolsResult,
} from "../../src/error/base.js";

describe("ToolsResult", () => {
  it("models a success as status/message with no code", () => {
    const result = ToolsResult.success({ content: "done" });
    expect(result.status).toBe("success");
    expect(result.ok).toBe(true);
    expect(result.message).toEqual({ content: "done" });
    expect(result.code).toBeUndefined();
    expect(result.cause).toBeUndefined();
  });

  it("models a failure as status/code/message/cause", () => {
    const cause = new Error("disk");
    const result = ToolsResult.failure("write failed", DataCode.EditParseError, cause);
    expect(result.status).toBe("error");
    expect(result.ok).toBe(false);
    expect(result.message).toBe("write failed");
    expect(result.code).toBe(DataCode.EditParseError);
    expect(result.cause).toBe(cause);
  });

  it("keeps ok/err/appError/failure helpers consistent", () => {
    const success = ok(1);
    expect(isToolsSuccess<number>(success)).toBe(true);
    if (!isToolsSuccess<number>(success)) throw new Error("unreachable");
    expect(success.message).toBe(1);

    const failureResult = err(failure("nope", DataCode.CompactUnknown));
    expect(isToolsFailure(failureResult)).toBe(true);
    expect(failureResult.message).toBe("nope");
    expect(failureResult.code).toBe(DataCode.CompactUnknown);

    const cause = new Error("legacy");
    const legacy = appError(DataCode.EditIoError, "old", cause);
    expect(legacy.status).toBe("error");
    expect(legacy.message).toBe("old");
    expect(legacy.code).toBe(DataCode.EditIoError);
    expect(legacy.cause).toBe(cause);
  });
});

describe("SystemError", () => {
  it("extends Error and carries code/cause without status", () => {
    const cause = new Error("missing key");
    const error = new SystemError(SystemCode.ToolConfigError, "api key missing", { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("SystemError");
    expect(error.code).toBe(SystemCode.ToolConfigError);
    expect(error.message).toBe("api key missing");
    expect(error.cause).toBe(cause);
    expect("status" in error).toBe(false);
  });
});
