import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import {
  PreviewAutomationEvaluateInput,
  PreviewAutomationHost,
  PreviewAutomationPressInput,
  PreviewAutomationWaitForInput,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationStatus,
} from "./previewAutomation.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const decodeAutomationHost = Schema.decodeUnknownSync(PreviewAutomationHost);
const decodeAutomationStatus = Schema.decodeUnknownSync(PreviewAutomationStatus);

describe("PreviewAutomationHost", () => {
  it("accepts legacy hosts and current operation advertisements", () => {
    expect(decodeAutomationHost({ clientId: "legacy", environmentId: "environment-1" })).toEqual({
      clientId: "legacy",
      environmentId: "environment-1",
    });
    expect(
      decodeAutomationHost({
        clientId: "current",
        environmentId: "environment-1",
        supportedOperations: ["status", "resize"],
      }).supportedOperations,
    ).toEqual(["status", "resize"]);
  });
});

describe("PreviewAutomationStatus", () => {
  it("accepts old hosts without viewport data and exposes it from current hosts", () => {
    const base = {
      available: true,
      visible: false,
      tabId: "preview-t",
      url: "https://example.com",
      title: "Example",
      loading: false,
    };
    expect(decodeAutomationStatus(base)).toEqual(base);
    expect(
      decodeAutomationStatus({
        ...base,
        viewportSetting: { _tag: "preset", presetId: "pixel-8", width: 412, height: 915 },
        viewport: { width: 412, height: 915 },
      }).viewport,
    ).toEqual({ width: 412, height: 915 });
  });
});

const decodePressInput = Schema.decodeUnknownSync(PreviewAutomationPressInput);
describe("PreviewAutomationPressInput", () => {
  it("accepts the single-space key while rejecting empty and padded keys", () => {
    expect(decodePressInput({ key: " " })).toEqual({ key: " " });
    expect(decodePressInput({ key: " ", modifiers: ["Shift"] })).toEqual({
      key: " ",
      modifiers: ["Shift"],
    });
    expect(decodePressInput({ key: "Enter" })).toEqual({ key: "Enter" });
    for (const key of ["", "  ", "\t", " Enter ", " a", "a "]) {
      expect(() => decodePressInput({ key })).toThrow();
    }
  });
});

const decodeWaitForInput = Schema.decodeUnknownSync(PreviewAutomationWaitForInput);
const encodeWaitForInput = Schema.encodeSync(PreviewAutomationWaitForInput);
describe("PreviewAutomationWaitForInput", () => {
  it("keeps edge whitespace in wait text while rejecting blank text", () => {
    const input = { text: "READY ", timeoutMs: 60 };
    expect(decodeWaitForInput(input)).toEqual(input);
    expect(encodeWaitForInput(input)).toEqual(input);
    for (const text of ["", "   "]) {
      expect(() => decodeWaitForInput({ text })).toThrow();
    }
  });
});

describe("PreviewAutomationEvaluateInput", () => {
  const decode = Schema.decodeUnknownSync(PreviewAutomationEvaluateInput);

  it("trims expressions and rejects blank or oversized scripts", () => {
    expect(decode({ expression: "\n1+1 " })).toEqual({ expression: "1+1" });
    expect(() => decode({ expression: " \n " })).toThrow();
    expect(() => decode({ expression: "a".repeat(64_001) })).toThrow();
  });
});

describe("PreviewAutomationInvalidSelectorError", () => {
  const invalidSelector = (selectorKind: "locator" | "selector") =>
    new PreviewAutomationInvalidSelectorError({
      operation: "click",
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "session-1",
      providerInstanceId: ProviderInstanceId.make("claude"),
      clientId: "desktop",
      connectionId: "connection-1",
      requestId: "request-1",
      timeoutMs: 15_000,
      remoteTag: "Error",
      remoteMessageLength: 0,
      cause: null,
      selectorKind,
      selectorLength: 42,
    });

  it("tells agents which locator forms are accepted and where CSS goes", () => {
    const { message } = invalidSelector("locator");
    expect(message).toContain("aria-ref=");
    expect(message).toMatch(/role/);
    expect(message).toMatch(/text/);
    expect(message).toMatch(/CSS[^.]*\bselector\b/);
  });

  it("points an invalid CSS selector at the locator alternative", () => {
    const { message } = invalidSelector("selector");
    expect(message).toMatch(/CSS/);
    expect(message).toMatch(/\blocator\b/);
    expect(message).toContain("aria-ref=");
  });
});
