import { describe, expect, it } from "vite-plus/test";

import { deriveRuntimeLockfile } from "./stage-runtime-deps.ts";

const workspace = `---
lockfileVersion: '9.0'
packages:
  ignored@1.0.0: {}
---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:
  apps/server:
    dependencies:
      runtime:
        specifier: ^1.0.0
        version: 1.2.0(peer@2.0.0)

packages:
  runtime@1.2.0:
    peerDependencies:
      peer: ^2.0.0
  peer@2.0.0: {}
  '@scope/optional@3.0.0':
    os: [linux]
  shared@4.0.0: {}
  unused@5.0.0: {}

snapshots:
  runtime@1.2.0(peer@2.0.0):
    dependencies:
      peer: 2.0.0
      shared: 4.0.0
    optionalDependencies:
      alias: '@scope/optional@3.0.0'
  peer@2.0.0:
    dependencies:
      shared: 4.0.0
  '@scope/optional@3.0.0':
    optional: true
  shared@4.0.0: {}
  unused@5.0.0: {}
`;

describe("deriveRuntimeLockfile", () => {
  it("copies settings and the dependency closure into a standalone importer", () => {
    expect(deriveRuntimeLockfile(workspace, "apps/server", { runtime: "1.2.0" })).toBe(
      `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:
  .:
    dependencies:
      'runtime':
        specifier: '1.2.0'
        version: '1.2.0(peer@2.0.0)'

packages:
  'runtime@1.2.0':
    peerDependencies:
      peer: ^2.0.0
  'peer@2.0.0': {}
  'shared@4.0.0': {}
  '@scope/optional@3.0.0':
    os: [linux]

snapshots:
  'runtime@1.2.0(peer@2.0.0)':
    dependencies:
      peer: 2.0.0
      shared: 4.0.0
    optionalDependencies:
      alias: '@scope/optional@3.0.0'
  'peer@2.0.0':
    dependencies:
      shared: 4.0.0
  'shared@4.0.0': {}
  '@scope/optional@3.0.0':
    optional: true
`,
    );
  });

  it("rejects missing direct dependencies and transitive packages", () => {
    expect(() => deriveRuntimeLockfile(workspace, "apps/server", { absent: "1.0.0" })).toThrow(
      "Missing runtime dependency absent in pnpm-lock.yaml importer apps/server.",
    );
    expect(() =>
      deriveRuntimeLockfile(workspace.replace("  shared@4.0.0: {}\n", ""), "apps/server", {
        runtime: "1.2.0",
      }),
    ).toThrow("Missing runtime package shared@4.0.0 in pnpm-lock.yaml.");
  });
});
