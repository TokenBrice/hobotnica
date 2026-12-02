import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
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
      { file: "apps/server/src/Scope.ts", binaries: [{ name: "systemd-run" }] },
    ],
  }),
);

const baseline: Findings = {
  files: ["apps/server/src/a.ts", "apps/server/src/b.ts"],
  dependencies: ["apps/server/package.json:stream-chain", "apps/server/package.json:stream-json"],
  binaries: ["apps/server/src/Scope.ts:systemd-run"],
};

describe("check-knip-production", () => {
  it("keys files by path and dependencies and binaries by their file, sorted", () => {
    expect(findingsFromReport(report)).toEqual(baseline);
  });

  it("passes when Knip reports exactly the baseline", () => {
    expect(ratchetFailure(baseline, baseline, 0)).toBeUndefined();
  });

  it("fails on a finding the baseline does not list", () => {
    const current = { ...baseline, files: [...baseline.files, "apps/server/src/c.ts"] };
    expect(compareToBaseline(baseline, current).added.files).toEqual(["apps/server/src/c.ts"]);
    expect(ratchetFailure(baseline, current, 1)).toContain("files: apps/server/src/c.ts");
  });

  it("fails on a baseline entry Knip no longer reports, so the baseline shrinks", () => {
    const current = { ...baseline, dependencies: ["apps/server/package.json:stream-json"] };
    expect(compareToBaseline(baseline, current).stale.dependencies).toEqual([
      "apps/server/package.json:stream-chain",
    ]);
    expect(ratchetFailure(baseline, current, 0)).toContain(
      "no longer reports. Remove them:\n  dependencies: apps/server/package.json:stream-chain",
    );
  });

  it("fails when Knip exits nonzero on a report matching the baseline", () => {
    expect(ratchetFailure(baseline, baseline, 2)).toContain("knip exited with 2");
  });

  it("passes on an empty baseline once every orphan is gone", () => {
    const empty: Findings = { files: [], dependencies: [], binaries: [] };
    expect(ratchetFailure(empty, empty, 0)).toBeUndefined();
  });

  it("flags baseline lists that are unsorted or hold duplicates", () => {
    expect(unsortedBaselineTypes(baseline)).toEqual([]);
    expect(
      unsortedBaselineTypes({
        files: ["b.ts", "a.ts"],
        dependencies: ["x:y", "x:y"],
        binaries: [],
      }),
    ).toEqual(["files", "dependencies"]);
  });
});
