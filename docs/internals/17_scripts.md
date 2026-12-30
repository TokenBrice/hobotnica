# Scripts

Repository and package scripts are written in TypeScript with Effect and `effect/cli`, executed directly by the pinned Node runtime (`#!/usr/bin/env node`). Do not route around Effect with plain Node glue scripts.

## Rules

- **CLI parsing with `effect/cli`.** Define commands, flags, and positional args with `Command.make`, `Flag`, and `Argument` (validating values with `Flag.withSchema`). Do not hand-roll `process.argv` parsers or add third-party CLI parsers.
- **Platform services over raw Node built-ins.** Use Effect platform services—`FileSystem.FileSystem`, `Path.Path`, `ChildProcess` / `ChildProcessSpawner`, `Config`, `Console`, and `HttpClient`—provided via `@effect/platform-node/NodeServices`. Do not import `node:fs`, `node:child_process`, or read `process.env` directly, and do not suppress `nodeBuiltinImport` unless an external API genuinely requires it (with an explicit `-- <reason>` comment).
- **Scoped resources and typed errors.** Follow [Effect services](./02_effect-services.md): subpath namespace imports (`import * as Effect from "effect/Effect"`), `Schema.TaggedError` for failures, `Effect.fn("...")` for reusable steps, and `Effect.scoped` (such as `fs.makeTempDirectoryScoped`) so temporary directories and child processes always clean up.
- **Importable and testable entrypoints.** Export the core Effect functions and guard CLI execution behind `if (import.meta.main)`:

  ```ts
  if (import.meta.main) {
    Command.run(command, { version: "0.0.0" }).pipe(
      Effect.provide(NodeServices.layer),
      NodeRuntime.runMain,
    );
  }
  ```

- **References:** [`scripts/check-knip-production.ts`](../../scripts/check-knip-production.ts) and [`scripts/dev-runner.ts`](../../scripts/dev-runner.ts).

Pre-commit formats and lints staged files. CI and `vp run check:changed` check for unused files,
dependencies, and exports with `knip:check:static`. It counts tests as entries, so code only tests
reach passes. `knip:check:production`
([`scripts/check-knip-production.ts`](../../scripts/check-knip-production.ts)) runs `knip --production`,
where `ignoreExportsUsedInFile: true` skips symbols referenced within their own file and the
`!`-suffixed `project` negations in `knip.jsonc` drop tests, testkits, and tooling, ratcheting
unused files, dependencies, binaries, and production exports against
[`scripts/knip-production-baseline.json`](../../scripts/knip-production-baseline.json), which is empty. Test harness
exports are excluded. The check fails on new findings and stale baseline entries. Run
`vp run knip:check:production --prune` to drop stale entries when you delete or use the orphans they
name.
Changes under `apps/desktop/` or to `rust-toolchain.toml` also run the desktop Cargo test, clippy, and rustfmt checks in `check:changed`.

Generated files are checked, not trusted. Each generator takes `--check`, which exits non-zero
instead of writing when the committed output is stale, and CI plus `check:changed` run it when its
inputs change: `graphqlgen` for `packages/source-control-github`, and
[`scripts/generate-cockpit-wire-types.ts`](../../scripts/generate-cockpit-wire-types.ts)
(`vp run generate:cockpit-wire-types`, `vp run check:cockpit-wire-types`) for changes to the
generator itself, under `packages/contracts/src/` or `packages/contracts/scripts/`, or to the
compiler inputs it resolves (`tsconfig.base.json`, `packages/contracts/tsconfig.json`,
`scripts/package.json`, `pnpm-lock.yaml`). It formats its output with `oxfmt`, so a second run is
byte-identical. It reads the compiler API from `typescript-legacy`, because the
native compiler exports none.

## Exceptions

### Zero-dependency plain Node

These scripts run where `node_modules` does not exist, so they import only `node:*` built-ins (and
each other) and never Effect or a workspace package:

- [`scripts/check-versions.ts`](../../scripts/check-versions.ts) and
  [`scripts/release-bump.mjs`](../../scripts/release-bump.mjs): `release.yml` checks out the release
  commit and runs `check-versions.ts` with `install: "false"`.
- [`.github/scripts/release-gate.mjs`](../../.github/scripts/release-gate.mjs) and
  [`.github/scripts/auto-release.mjs`](../../.github/scripts/auto-release.mjs): the release gate and
  `auto-release.yml` also run with `install: "false"`.
- [`scripts/setup-worktree.ts`](../../scripts/setup-worktree.ts): the `hobotnica.json`
  `runOnWorktreeCreate` script, which runs before `vp i` in a fresh worktree.

Adding an import from `node_modules` to any of them breaks a release or worktree setup without
failing a normal CI run. Their tests (`check-versions.test.ts`, `release-gate.test.mjs`,
`auto-release.test.mjs`, `setup-worktree.test.ts`) run in the scripts suite.

### Other plain scripts

Thin bootstrap and packaging shell scripts that run before dependencies exist (such as
[`scripts/install.sh`](../../scripts/install.sh) and
[`packaging/linux/install-user-service.sh`](../../packaging/linux/install-user-service.sh)), the
installed-bundle verifier [`scripts/smoke-installed-artifact.ts`](../../scripts/smoke-installed-artifact.ts)
(plain Node, but it needs installed dependencies such as `typescript-legacy`), the server's dev watch
launcher ([`apps/server/scripts/dev.ts`](../../apps/server/scripts/dev.ts)), the shard weight updater
([`update-test-shard-weights.ts`](../../apps/server/scripts/update-test-shard-weights.ts)), and Node
startup profiling utilities ([`scripts/profile-startup.mjs`](../../scripts/profile-startup.mjs)) do
not use `effect/cli`.
