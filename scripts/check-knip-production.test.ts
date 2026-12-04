import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  checkKnipProduction,
  compareToBaseline,
  findingsFromReport,
  KnipReport,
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
        exports: [{ name: "Zebra" }, { name: "Apple" }],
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

  it("scopes the contracts report to contract exports", () => {
    expect(findingsFromReport(report, true)).toEqual({
      files: [],
      dependencies: [],
      binaries: [],
      exports: ["packages/contracts/src/rpc.ts:UnusedRpc"],
    });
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

  it("fails on a baseline entry Knip no longer reports, so the baseline shrinks", () => {
    const current = { ...baseline, exports: baseline.exports.slice(1) };
    expect(compareToBaseline(baseline, current).stale.exports).toEqual([
      "apps/server/src/Scope.ts:Apple",
    ]);
    expect(ratchetFailure(baseline, current, 0)).toContain(
      "no longer reports. Remove them:\n  exports: apps/server/src/Scope.ts:Apple",
    );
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

effectIt.live("ratchets schemas against actual Knip results across production workspaces", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "knip-contracts-test-" });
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
      export const CockpitSchema = Schema.Number;
      export const SharedSchema = Schema.Boolean;
      export const GeneratedSchema = Schema.Literal("generator");
      export const DeadSchema = Schema.Literal("unused");
    `,
    );
    yield* write(
      "packages/contracts/scripts/cockpitWireTypes.source.ts",
      'import type { GeneratedSchema } from "../src/index.ts"; export type Wire = typeof GeneratedSchema;',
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
        console.log(${schema});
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
    yield* write(
      "scripts/knip-contracts-baseline.json",
      JSON.stringify({
        files: [],
        dependencies: [],
        binaries: [],
        exports: ["packages/contracts/src/index.ts:DeadSchema"],
      }),
    );

    yield* checkKnipProduction(root, true);

    const repoRoot = path.join(import.meta.dirname, "..");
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
    yield* write(
      "scripts/knip-production-baseline.json",
      JSON.stringify({ files: [], dependencies: [], binaries: [], exports: [] }),
    );
    const productionError = yield* Effect.flip(checkKnipProduction(root, false));
    expect(productionError.message).toContain("apps/server/src/bin.ts:UnusedOutsideContracts");
    expect(productionError.message).toContain("apps/cockpit/src/index.ts:UnusedOutsideContracts");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
