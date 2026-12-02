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

  it("keeps other settings when a legacy each-wake roster exceeds the seat cap", () => {
    const roster = { id: "wide", name: "Wide", keywords: ["wide"], wakePolicy: "each" };
    const parsed = parseProjectFile(
      JSON.stringify({
        worktreeSubmodules: "none",
        ignoreRepositories: ["vendor/lib"],
        teamRosters: [{ ...roster, seats: [{ id: "seat", count: 21 }] }],
      }),
    );

    expect(parsed).toEqual({
      worktreeSubmodules: "none",
      ignoreRepositories: ["vendor/lib"],
      teamRosters: [{ ...roster, wakePolicy: "all_settled", seats: [{ id: "seat", count: 21 }] }],
    });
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

  it("keeps legacy hash bytes and hashes new policies as ordered sets", () => {
    const definition = { name: "check", command: "vp run check:changed" };
    const legacyHash = "9a0d90d8f0b15db6f8125a8cda5186155ce9eb62ec26a96ecb96cf4524cc340e";
    expect(verifyGateDefinitionHash(definition)).toBe(legacyHash);
    expect(verifyGateDefinitionHash({ ...definition, requireBefore: [], autoRunOn: [] })).toBe(
      legacyHash,
    );
    expect(
      verifyGateDefinitionHash({
        ...definition,
        requireBefore: ["pr_merge", "pr_create", "pr_merge"],
        autoRunOn: ["pre_pr"],
      }),
    ).toBe("fbf2ab8be7f2286da1decb592017cf915401906594332022ac6b98e8a2a90fe7");
  });

  it.each([
    { requireBefore: ["pr_publish"] },
    { requireBefore: ["pr_create", "pr_create"] },
    { requireBefore: ["pr_create", "pr_merge", "pr_create"] },
    { autoRunOn: ["post_pr"] },
    { autoRunOn: ["pre_pr", "pre_pr"] },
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
