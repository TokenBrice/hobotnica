import * as Schema from "effect/Schema";
import { PROJECT_FILE_BACKED_SETTINGS } from "@hobotnica/contracts";
import { describe, expect, it } from "vite-plus/test";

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

describe("removed verifyGates key", () => {
  it("is ignored, even when invalid, so the rest of the file still loads", () => {
    const scripts = [{ name: "Setup Worktree", command: "vp i", runOnWorktreeCreate: true }];
    const decoded = decodeJson(
      JSON.stringify({ verifyGates: [{ name: "../escape", command: "\0" }], scripts }),
    );
    expect(decoded).toEqual({ scripts });
    expect(PROJECT_FILE_BACKED_SETTINGS).not.toHaveProperty("verifyGates");
  });
});
