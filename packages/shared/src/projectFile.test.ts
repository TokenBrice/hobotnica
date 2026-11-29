import * as Schema from "effect/Schema";
import { PROJECT_FILE_BACKED_SETTINGS } from "@hobotnica/contracts";
import { describe, expect, it } from "vite-plus/test";

import { verifyGateDefinitionHash } from "./verifyGate.ts";
import { parseProjectFile, ProjectFileFromJson } from "./projectFile.ts";

const decodeJson = Schema.decodeUnknownSync(ProjectFileFromJson);

describe("ProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("parseProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseProjectFile(`{
        /* See https://t3.codes/schema/t3.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });
});

describe("verification gate proposals", () => {
  const gate = { name: "check", command: "printf clean" };

  it("accepts normalized definitions and pins execution and retry parameters", () => {
    expect(decodeJson(JSON.stringify({ verifyGates: [gate] })).verifyGates).toEqual([gate]);
    expect(PROJECT_FILE_BACKED_SETTINGS).not.toHaveProperty("verifyGates");
    const hash = verifyGateDefinitionHash(gate);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      verifyGateDefinitionHash({
        ...gate,
        cwd: ".",
        timeoutMs: 60_000,
        isolatedCheckout: false,
        maxConsecutiveFailures: 3,
      }),
    ).toBe(hash);
    for (const changes of [
      { name: "other" },
      { command: "printf changed" },
      { cwd: "nested/path" },
      { isolatedCheckout: true },
      { timeoutMs: 120_000 },
      { maxConsecutiveFailures: 4 },
    ])
      expect(verifyGateDefinitionHash({ ...gate, ...changes })).not.toBe(hash);
  });

  it.each([
    { name: "../escape" },
    { command: "   " },
    { command: "\0" },
    { cwd: "../escape" },
    { cwd: "/absolute" },
    { cwd: "a/../b" },
    { cwd: "a//b" },
    { cwd: "C:\\windows" },
    { timeoutMs: 600_001 },
    { timeoutMs: 0 },
    { maxConsecutiveFailures: 0 },
    { maxConsecutiveFailures: 11 },
  ])("rejects an invalid proposal %j", (changes) => {
    expect(() => decodeJson(JSON.stringify({ verifyGates: [{ ...gate, ...changes }] }))).toThrow();
  });
});
