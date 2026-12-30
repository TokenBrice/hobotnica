import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  checkKnipProduction,
  findingsFromReport,
  knipFailure,
  KnipReport,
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

const findings = {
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
  it("sorts findings by file and name and excludes test harness and *ForTest exports", () => {
    expect(findingsFromReport(report)).toEqual(findings);
  });

  it("passes without findings and fails on every finding", () => {
    const none = { files: [], dependencies: [], binaries: [], exports: [] };
    expect(knipFailure(none, 0)).toBeUndefined();
    const failure = knipFailure(findings, 0);
    for (const line of [
      "files: apps/server/src/a.ts",
      "dependencies: apps/server/package.json:stream-json",
      "binaries: apps/server/src/Scope.ts:systemd-run",
      "exports: packages/contracts/src/rpc.ts:UnusedRpc",
    ]) {
      expect(failure).toContain(line);
    }
  });

  it("fails when Knip exits nonzero without a finding", () => {
    const none = { files: [], dependencies: [], binaries: [], exports: [] };
    expect(knipFailure(none, 2)).toContain("knip exited with 2");
  });
});

effectIt.live("fails on unused production exports and passes once they are gone", () =>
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
        import * as Schema from "effect/Schema";
        import { ${schema} } from "@hobotnica/contracts";
        export const UsedInSameFile = "local";
        console.log(${schema}, UsedInSameFile);
        export const UnusedOutsideContracts = Schema.String;
        export const resetForTest = Schema.String;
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
    yield* fs.symlink(path.join(repoRoot, "knip.jsonc"), path.join(root, "knip.jsonc"));

    const { message } = yield* Effect.flip(checkKnipProduction(root));
    const unused = [...message.matchAll(/^ {2}exports: (.*)$/gm)].map(([, entry]) => entry);
    // Exported symbols used inside their own file, test hooks and testkits must not be reported.
    expect(unused).toEqual([
      "apps/cockpit/src/index.ts:UnusedOutsideContracts",
      "apps/server/src/bin.ts:UnusedOutsideContracts",
      "packages/contracts/src/index.ts:deadContractHelper",
      "packages/shared/src/index.ts:UnusedOutsideContracts",
    ]);

    for (const entry of unused) {
      const [file = "", name = ""] = entry!.split(":");
      const source = yield* fs.readFileString(path.join(root, file));
      yield* write(
        file,
        source
          .split("\n")
          .filter((line) => !line.includes(name))
          .join("\n"),
      );
    }
    yield* checkKnipProduction(root);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
