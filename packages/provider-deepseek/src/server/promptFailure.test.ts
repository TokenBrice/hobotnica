import { assert, describe, it } from "@effect/vitest";
import { AcpProcessExitedError, AcpRequestError } from "effect-acp/errors";
import { deepSeekPromptFailure } from "./promptFailure.ts";

const requestError = (errorMessage: string, options: { code?: number; data?: unknown } = {}) =>
  new AcpRequestError({
    code: options.code ?? -32603,
    errorMessage,
    ...(options.data === undefined ? {} : { data: options.data }),
  });

describe("deepSeekPromptFailure", () => {
  it.each([
    ["402 Insufficient Balance", "usage_limit", "402", false],
    ["Insufficient Balance", "usage_limit", "-32603", false],
    ["HTTP 429: Rate limit reached", "usage_limit", "429", true],
    ["Too Many Requests", "usage_limit", "-32603", true],
    [
      "Error code: 401 - Authentication Fails, Your api key is invalid",
      "permission_error",
      "401",
      false,
    ],
    ["Authentication Fails (governor)", "permission_error", "-32603", false],
    ["400 Model Not Exist", "validation_error", "400", false],
    ["model deepseek-old does not exist", "validation_error", "-32603", false],
    ["503 Service overloaded", "transport_error", "503", true],
    ["request failed with status code 502", "transport_error", "502", true],
  ] as const)("classifies %s", (message, failureClass, code, retryable) => {
    assert.deepEqual(deepSeekPromptFailure(requestError(message)), {
      class: failureClass,
      message,
      code,
      retryable,
    });
  });

  it("keeps the reason and JSON-RPC code of other errors", () => {
    assert.deepEqual(deepSeekPromptFailure(requestError("session is busy", { code: -32602 })), {
      class: "provider_error",
      message: "session is busy",
      code: "-32602",
      retryable: null,
    });
    // Numbers inside a sentence are not HTTP statuses.
    assert.equal(
      deepSeekPromptFailure(requestError("Read 429 files before the step failed")).class,
      "provider_error",
    );
  });

  it("reads the reason from data behind a generic message", () => {
    for (const data of [
      "402 Insufficient Balance",
      { details: "402 Insufficient Balance" },
      { message: "402 Insufficient Balance" },
    ]) {
      const failure = deepSeekPromptFailure(requestError("Internal error", { data }));
      assert.equal(failure.message, "402 Insufficient Balance");
      assert.equal(failure.class, "usage_limit");
    }
    assert.equal(
      deepSeekPromptFailure(requestError("Internal error", { data: { details: 7 } })).message,
      "Internal error",
    );
  });

  it("tells the user to sign in when an auth_required error says nothing else", () => {
    const failure = deepSeekPromptFailure(requestError("", { code: -32000 }));
    assert.equal(failure.class, "permission_error");
    assert.equal(failure.code, "-32000");
    assert.include(failure.message, "The provider needs you to sign in");
  });

  it("redacts the API key and home directory", () => {
    const failure = deepSeekPromptFailure(
      requestError("401 bad key ds-literal-key in /home/user/.dsh"),
      { sensitiveValues: ["ds-literal-key"], homeDirectory: "/home/user" },
    );
    assert.equal(failure.message, "401 bad key [redacted] in ~/.dsh");
  });

  it("reports a lost process as every ACP driver does", () => {
    const failure = deepSeekPromptFailure(new AcpProcessExitedError({ code: 1 }));
    assert.equal(failure.class, "transport_error");
    assert.include(failure.message, "The provider process exited with code 1");
  });
});
