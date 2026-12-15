import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  PRUNE_COMMAND,
  checkKnipProduction,
  compareToBaseline,
  findingsFromReport,
  formatBaseline,
  KnipReport,
  pruneBaseline,
  ratchetFailure,
  unsortedBaselineTypes,
  type Findings,
} from "./check-knip-production.ts";

const report = Schema.decodeSync(KnipReport)(
  JSON.stringify({
    issues: [
      { file: "apps/server/src/b.ts", files: [{ name: "apps/server/src/b.ts" }], binaries: [] },
      { file: "apps/server/src/a.ts", files: [{ name: "apps/server/src/a.ts" }] },
      {
        file: "apps/server/package.json",
        dependencies: [{ name: "stream-json" }, { name: "stream-chain" }],
        files: [],
      },
      {
        file: "apps/server/src/Scope.ts",
        binaries: [{ name: "systemd-run" }],
        exports: [{ name: "Zebra" }, { name: "Apple" }, { name: "resetScopeForTest" }],
      },
      {
        file: "packages/contracts/src/rpc.ts",
        exports: [{ name: "UnusedRpc" }],
      },
      {
        file: "packages/shared/src/testing/fixture.ts",
        exports: [{ name: "TestFixture" }],
      },
      {
        file: "apps/server/src/testUtils/fixture.ts",
        exports: [{ name: "TestFixture" }],
      },
      {
        file: "apps/server/src/Scope.testkit.ts",
        exports: [{ name: "TestFixture" }],
      },
    ],
  }),
);

const baseline: Findings = {
  files: ["apps/server/src/a.ts", "apps/server/src/b.ts"],
  dependencies: ["apps/server/package.json:stream-chain", "apps/server/package.json:stream-json"],
  binaries: ["apps/server/src/Scope.ts:systemd-run"],
  exports: [
    "apps/server/src/Scope.ts:Apple",
    "apps/server/src/Scope.ts:Zebra",
    "packages/contracts/src/rpc.ts:UnusedRpc",
  ],
};

describe("check-knip-production", () => {
  it("sorts findings by file and name and excludes test harness exports", () => {
    expect(findingsFromReport(report)).toEqual(baseline);
  });

  it("passes when Knip reports exactly the baseline", () => {
    expect(ratchetFailure(baseline, baseline, 0)).toBeUndefined();
  });

  it("fails on a finding the baseline does not list", () => {
    const current = {
      ...baseline,
      exports: [...baseline.exports, "packages/contracts/src/rpc.ts:NewRpc"],
    };
    expect(compareToBaseline(baseline, current).added.exports).toEqual([
      "packages/contracts/src/rpc.ts:NewRpc",
    ]);
    expect(ratchetFailure(baseline, current, 0)).toContain(
      "exports: packages/contracts/src/rpc.ts:NewRpc",
    );
  });

  it("fails on a baseline entry Knip no longer reports and prints the --prune command", () => {
    const current = { ...baseline, exports: baseline.exports.slice(1) };
    expect(compareToBaseline(baseline, current).stale.exports).toEqual([
      "apps/server/src/Scope.ts:Apple",
    ]);
    const failure = ratchetFailure(baseline, current, 0);
    expect(failure).toContain(
      "no longer reports. Remove them:\n  exports: apps/server/src/Scope.ts:Apple",
    );
    expect(failure).toContain(PRUNE_COMMAND);
  });

  it("prunes stale entries without adding new findings", () => {
    const current: Findings = {
      files: ["apps/server/src/b.ts", "apps/server/src/new.ts"],
      dependencies: ["apps/server/package.json:stream-json"],
      binaries: [],
      exports: [
        "apps/server/src/Scope.ts:Zebra",
        "packages/contracts/src/rpc.ts:NewRpc",
        "packages/contracts/src/rpc.ts:UnusedRpc",
      ],
    };
    expect(pruneBaseline(baseline, current)).toEqual({
      files: ["apps/server/src/b.ts"],
      dependencies: ["apps/server/package.json:stream-json"],
      binaries: [],
      exports: ["apps/server/src/Scope.ts:Zebra", "packages/contracts/src/rpc.ts:UnusedRpc"],
    });
  });

  it("fails when Knip exits nonzero on a report matching the baseline", () => {
    expect(ratchetFailure(baseline, baseline, 2)).toContain("knip exited with 2");
  });

  it("passes on an empty baseline once every orphan is gone", () => {
    const empty: Findings = { files: [], dependencies: [], binaries: [], exports: [] };
    expect(ratchetFailure(empty, empty, 0)).toBeUndefined();
  });

  it("flags baseline lists that are unsorted or hold duplicates", () => {
    expect(unsortedBaselineTypes(baseline)).toEqual([]);
    expect(
      unsortedBaselineTypes({
        files: ["b.ts", "a.ts"],
        dependencies: ["x:y", "x:y"],
        binaries: [],
        exports: ["src/z.ts:Zebra", "src/a.ts:Apple", "src/a.ts:Apple"],
      }),
    ).toEqual(["files", "dependencies", "exports"]);
  });
});

effectIt.live("ratchets production exports and prunes stale entries without adding new ones", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "knip-production-test-" });
    const write = Effect.fnUntraced(function* (file: string, contents: string) {
      const target = path.join(root, file);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, contents);
    });

    yield* write(
      "package.json",
      JSON.stringify({ name: "fixture", workspaces: ["apps/*", "packages/*"] }),
    );
    yield* write(
      "packages/contracts/package.json",
      JSON.stringify({
        name: "@hobotnica/contracts",
        exports: "./src/index.ts",
        dependencies: { effect: "*" },
      }),
    );
    yield* write(
      "packages/contracts/src/index.ts",
      `
      import * as Schema from "effect/Schema";
      export const ServerSchema = Schema.String;
      export const LocalOnlySchema = Schema.String;
      export const ComposedSchema = Schema.Struct({ local: LocalOnlySchema });
      export const CockpitSchema = Schema.Number;
      export const SharedSchema = Schema.Boolean;
      export const GeneratedSchema = Schema.Literal("generator");
      export function deadContractHelper() { return 1; }
    `,
    );
    yield* write(
      "packages/contracts/scripts/cockpitWireTypes.source.ts",
      'import type { ComposedSchema, GeneratedSchema } from "../src/index.ts"; export type Wire = typeof GeneratedSchema | typeof ComposedSchema;',
    );
    const consumers = [
      ["apps/server", "src/bin.ts", "ServerSchema"],
      ["apps/cockpit", "src/index.ts", "CockpitSchema"],
      ["packages/shared", "src/index.ts", "SharedSchema"],
    ] as const;
    for (const [dir, entry, schema] of consumers) {
      yield* write(
        `${dir}/package.json`,
        JSON.stringify({
          name: `@fixture/${path.basename(dir)}`,
          exports: `./${entry}`,
          dependencies: { "@hobotnica/contracts": "*" },
        }),
      );
      yield* write(
        `${dir}/${entry}`,
        `
        import { ${schema} } from "@hobotnica/contracts";
        export const UsedInSameFile = "local";
        console.log(${schema}, UsedInSameFile);
        export const UnusedOutsideContracts = true;
      `,
      );
    }
    yield* fs.makeDirectory(path.join(root, "node_modules/@hobotnica"), { recursive: true });
    yield* fs.symlink(
      path.join(root, "packages/contracts"),
      path.join(root, "node_modules/@hobotnica/contracts"),
    );
    yield* fs.symlink(
      path.dirname(yield* path.fromFileUrl(new URL(import.meta.resolve("effect/package.json")))),
      path.join(root, "node_modules/effect"),
    );

    const repoRoot = path.join(import.meta.dirname, "..");
    yield* fs.makeDirectory(path.join(root, "scripts"), { recursive: true });
    yield* fs.symlink(path.join(repoRoot, "knip.jsonc"), path.join(root, "knip.jsonc"));
    yield* fs.symlink(
      path.join(repoRoot, "scripts/knip-schemas.ts"),
      path.join(root, "scripts/knip-schemas.ts"),
    );
    yield* fs.symlink(
      path.dirname(
        yield* path.fromFileUrl(new URL(import.meta.resolve("typescript-legacy/package.json"))),
      ),
      path.join(root, "node_modules/typescript-legacy"),
    );

    const baselinePath = "scripts/knip-production-baseline.json";
    // Baseline contains one stale entry and misses one real unused export (apps/cockpit).
    yield* write(
      baselinePath,
      formatBaseline({
        files: [],
        dependencies: [],
        binaries: [],
        exports: [
          "apps/server/src/bin.ts:StaleExport",
          "apps/server/src/bin.ts:UnusedOutsideContracts",
          "packages/contracts/src/index.ts:deadContractHelper",
          "packages/shared/src/index.ts:UnusedOutsideContracts",
        ],
      }),
    );

    const checkError = yield* Effect.flip(checkKnipProduction(root));
    expect(checkError.message).toContain("apps/cockpit/src/index.ts:UnusedOutsideContracts");
    expect(checkError.message).toContain("apps/server/src/bin.ts:StaleExport");
    expect(checkError.message).toContain(PRUNE_COMMAND);
    // Exported symbols used inside their own file must not be reported.
    expect(checkError.message).not.toContain("UsedInSameFile");
    expect(checkError.message).not.toContain("LocalOnlySchema");

    // --prune removes stale entries on disk, never adds new findings, and still fails on added ones.
    const pruneWithAddedError = yield* Effect.flip(checkKnipProduction(root, { prune: true }));
    expect(pruneWithAddedError.message).toContain(
      "apps/cockpit/src/index.ts:UnusedOutsideContracts",
    );
    expect(pruneWithAddedError.message).not.toContain("StaleExport");
    const afterPartialPrune = yield* fs.readFileString(path.join(root, baselinePath));
    expect(afterPartialPrune).not.toContain("StaleExport");
    expect(afterPartialPrune).not.toContain("apps/cockpit/src/index.ts:UnusedOutsideContracts");

    // Once the baseline has only stale entries (no new findings), --prune cleans it and succeeds.
    yield* write(
      baselinePath,
      formatBaseline({
        files: [],
        dependencies: [],
        binaries: [],
        exports: [
          "apps/cockpit/src/index.ts:UnusedOutsideContracts",
          "apps/server/src/bin.ts:StaleExport",
          "apps/server/src/bin.ts:UnusedOutsideContracts",
          "packages/contracts/src/index.ts:deadContractHelper",
          "packages/shared/src/index.ts:UnusedOutsideContracts",
        ],
      }),
    );
    yield* checkKnipProduction(root, { prune: true });
    const afterFullPrune = yield* fs.readFileString(path.join(root, baselinePath));
    expect(afterFullPrune).not.toContain("StaleExport");
    // A subsequent check passes cleanly against the pruned baseline.
    yield* checkKnipProduction(root);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
