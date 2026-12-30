// @effect-diagnostics nodeBuiltinImport:off -- Release staging copies native build artifacts and locks the release directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import { lock } from "proper-lockfile";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assertNotStockT3HomeSync } from "@hobotnica/shared/devHome";
import { selectStagedRuntimeDependencies } from "@hobotnica/shared/cliExternalPackages";
import { deriveRuntimeLockfile } from "@hobotnica/shared/stageRuntimeDeps";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";
import {
  type Metadata,
  type ReleaseUpdateError,
  capture,
  failure,
  io,
  pointer,
  privateDirectory,
  promised,
  prune,
  readBuildMetadata,
  readJson,
  readOptional,
  releaseDirectory,
  releaseMetadata,
  releasePath,
  run,
  runningEntrypoint,
  safePath,
  setPointer,
  unstampedBaselineId,
} from "./releaseStore.ts";

export const lockReleaseDirectory = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* io(() => privateDirectory(dir));
      yield* Effect.acquireRelease(
        promised(() => lock(dir, { retries: { retries: 12, minTimeout: 50, maxTimeout: 500 } })),
        (unlock) => promised(() => unlock()).pipe(Effect.ignore({ log: true })),
      );
      return yield* effect;
    }),
  );

export const withReleaseLock = <A, E, R>(effect: (dir: string) => Effect.Effect<A, E, R>) =>
  releaseDirectory().pipe(Effect.flatMap((dir) => lockReleaseDirectory(dir, effect(dir))));

const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** Repeats an explicit `--base-dir` so a printed command targets the same home. */
export const baseDirArgument = (baseDir: string | undefined) =>
  baseDir === undefined ? "" : ` --base-dir ${shellWord(NodePath.resolve(baseDir))}`;

const activateHint = (sha: string, baseDir: string | undefined) =>
  `Run \`hobotnica update activate${baseDirArgument(baseDir)} ${sha}\` to switch to it.`;

/** Names the active release and, when another release waits staged, the command that selects it. */
export const selectionReport = (
  active: string | null,
  staged: string | null,
  baseDir: string | undefined,
) => [
  `Active release: ${active ?? "none"}.`,
  ...(staged === null || staged === active
    ? []
    : [`Staged release: ${staged}.`, activateHint(staged, baseDir)]),
];

const isExecutableFile = (file: string) => {
  try {
    if (!NodeFS.statSync(file).isFile()) return false;
    NodeFS.accessSync(file, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const hasExecutableOnPath = (command: string, pathValue: string | undefined) => {
  if (pathValue === undefined || pathValue.length === 0) return false;
  for (const entry of pathValue.split(NodePath.delimiter)) {
    if (entry.length === 0) continue;
    if (isExecutableFile(NodePath.join(entry, command))) return true;
  }
  return false;
};

// `vp` is often installed only in the checkout's local `node_modules/.bin`, not globally on PATH.
const vpFallbackEnv = (
  env: NodeJS.ProcessEnv,
  roots: ReadonlyArray<string>,
  homeDir: string,
): Readonly<Record<string, string>> | undefined => {
  if (hasExecutableOnPath("vp", env.PATH)) return undefined;
  const seen = new Set<string>();
  for (const root of roots) {
    const binDir = NodePath.join(root, "node_modules", ".bin");
    if (seen.has(binDir)) continue;
    seen.add(binDir);
    const candidate = NodePath.join(binDir, "vp");
    assertNotStockT3HomeSync(binDir, { homeDir });
    assertNotStockT3HomeSync(candidate, { homeDir });
    if (!isExecutableFile(candidate)) continue;
    return {
      PATH: env.PATH && env.PATH.length > 0 ? `${env.PATH}${NodePath.delimiter}${binDir}` : binDir,
    };
  }
  return undefined;
};

const runVp = Effect.fn("ReleaseUpdate.vp")(function* (
  args: ReadonlyArray<string>,
  cwd: string,
  roots: ReadonlyArray<string>,
) {
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const overrides = yield* io(() => vpFallbackEnv(env, roots, homeDir));
  yield* run("vp", args, cwd, overrides);
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const schemaVersionAt = Effect.fn("ReleaseUpdate.schemaVersionAt")(function* (
  repo: string,
  sha: string,
) {
  const paths = yield* capture(
    "git",
    ["ls-tree", "--name-only", sha, "apps/server/src/persistence/Migrations/"],
    repo,
  );
  const version = Math.max(...Array.from(paths.matchAll(/\/(\d+)_/g), (match) => Number(match[1])));
  if (!Number.isFinite(version))
    return yield* failure(`Could not determine the migration version for ${sha}.`);
  return version;
});

const storeOptions = (checkout: string) => {
  const modules = readOptional(() =>
    readJson(
      NodePath.join(checkout, "node_modules", ".modules.yaml"),
      Schema.Struct({
        storeDir: Schema.String,
      }),
    ),
  );
  return modules === undefined
    ? []
    : ["--store-dir", assertNotStockT3HomeSync(NodePath.dirname(modules.storeDir))];
};

export const stageArtifact = Effect.fn("ReleaseUpdate.stageArtifact")(function* (
  dir: string,
  source: string,
  metadata: Metadata,
  releaseId = metadata.commitSha,
  publish: (operation: () => void) => Effect.Effect<void, ReleaseUpdateError> = io,
  vpRoots: ReadonlyArray<string> = [],
) {
  const target = yield* io(() => releasePath(dir, releaseId));
  if (yield* io(() => NodeFS.existsSync(target))) {
    yield* io(() => releaseMetadata(dir, releaseId));
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const temporary = yield* fs.makeTempDirectoryScoped({ directory: dir, prefix: ".stage-" });
  const workspace = NodePath.resolve(source, "../..");
  yield* io(() => {
    const sourceDist = NodePath.join(source, "dist");
    NodeFS.cpSync(sourceDist, NodePath.join(temporary, "dist"), {
      recursive: true,
      filter: (entry) => {
        assertNotStockT3HomeSync(entry);
        if (NodeFS.lstatSync(entry).isSymbolicLink())
          throw new Error(`Release build contains symlink ${entry}.`);
        return true;
      },
    });
    const manifest = readJson(
      NodePath.join(source, "package.json"),
      Schema.Struct({
        dependencies: Schema.Record(Schema.String, Schema.String),
      }),
    );
    const dependencies = selectStagedRuntimeDependencies(manifest.dependencies);
    for (const [name, specifier] of Object.entries(dependencies)) {
      const installed = readOptional(() =>
        readJson(
          assertNotStockT3HomeSync(NodePath.join(source, "node_modules", name, "package.json")),
          Schema.Struct({ version: Schema.String }),
        ),
      );
      if (installed !== undefined) dependencies[name] = installed.version;
      else if (specifier.startsWith("catalog:"))
        throw new Error(`Cannot resolve the installed version of ${name}.`);
    }
    NodeFS.writeFileSync(
      NodePath.join(temporary, "package.json"),
      JSON.stringify({
        name: "hobotnica-local-release",
        private: true,
        type: "module",
        dependencies,
      }) + "\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(temporary, "pnpm-lock.yaml"),
      deriveRuntimeLockfile(
        NodeFS.readFileSync(
          assertNotStockT3HomeSync(NodePath.join(workspace, "pnpm-lock.yaml")),
          "utf8",
        ),
        "apps/server",
        dependencies,
      ),
    );
    NodeFS.writeFileSync(
      NodePath.join(temporary, "release.json"),
      JSON.stringify(metadata) + "\n",
      {
        mode: 0o400,
      },
    );
    // An unstamped baseline's commitSha is the checkout HEAD at staging, not its build commit.
    if (releaseId === metadata.commitSha)
      NodeFS.writeFileSync(
        NodePath.join(temporary, "dist", "build-info.json"),
        JSON.stringify(metadata) + "\n",
      );
  });
  const store = yield* io(() => storeOptions(workspace));
  yield* runVp(
    [
      "i",
      "--frozen-lockfile",
      "--offline",
      "--",
      "--yes",
      "--ignore-workspace",
      // The lockfile is derived from the already-installed checkout; registry policy checks need metadata.
      "--trust-lockfile",
      ...store,
      "--package-import-method",
      "copy",
    ],
    temporary,
    [workspace, ...vpRoots],
  );
  yield* publish(() => {
    if (NodeFS.existsSync(target)) releaseMetadata(dir, releaseId);
    else NodeFS.renameSync(temporary, target);
  });
});

export const stage = Effect.fn("ReleaseUpdate.stage")(function* (
  from: string | undefined,
  baseDir?: string,
) {
  const cwd = yield* HostProcess.WorkingDirectory;
  const config = yield* ServerConfig.ServerConfig;
  const homeDir = yield* HostProcess.HomeDirectory;
  const fromPath =
    from === undefined
      ? undefined
      : yield* io(() => assertNotStockT3HomeSync(NodePath.resolve(cwd, from), { homeDir }));
  const fromCheckout = fromPath !== undefined && (yield* io(() => NodeFS.existsSync(fromPath)));
  const repo = yield* capture(
    "git",
    ["rev-parse", "--show-toplevel"],
    fromCheckout ? fromPath : cwd,
  ).pipe(Effect.flatMap((root) => io(() => assertNotStockT3HomeSync(root, { homeDir }))));
  const commonDir = yield* capture(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    repo,
  );
  const temporaryParent = yield* io(() => {
    assertNotStockT3HomeSync(commonDir, { homeDir });
    return assertNotStockT3HomeSync(NodeOS.tmpdir(), { homeDir });
  });
  const sha = yield* capture(
    "git",
    [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${fromCheckout ? "HEAD" : (from ?? "HEAD")}^{commit}`,
    ],
    repo,
  );
  const dir = yield* releaseDirectory();
  yield* io(() => privateDirectory(dir));
  const publish = (operation: () => void) => lockReleaseDirectory(dir, io(operation));
  const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if ((yield* io(() => pointer(dir, "current"))) === null && Option.isSome(runtime)) {
    const entry = yield* io(() => {
      const resolved = runningEntrypoint(runtime.value.pid);
      if (!resolved.endsWith("/dist/bin.mjs")) {
        throw new Error(
          "Cannot identify the running checkout build. Stop the server before staging.",
        );
      }
      return assertNotStockT3HomeSync(resolved);
    });
    const app = NodePath.dirname(NodePath.dirname(entry));
    const running = yield* io(() => readBuildMetadata(NodePath.dirname(entry)));
    const baselineRepo =
      running === undefined
        ? yield* capture("git", ["rev-parse", "--show-toplevel"], app)
        : undefined;
    const baselineSha = running?.commitSha ?? (yield* capture("git", ["rev-parse", "HEAD"], app));
    const baselineId = running === undefined ? unstampedBaselineId(baselineSha) : baselineSha;
    if (baselineRepo !== undefined) {
      yield* Effect.logWarning(
        "The running checkout build has no stamp. The baseline is staged separately.",
      );
    }
    const metadata = running ?? {
      commitSha: baselineSha,
      artifactId: NodeCrypto.randomUUID(),
      builtAt: yield* nowIso,
      schemaVersion: yield* schemaVersionAt(baselineRepo ?? repo, baselineSha),
    };
    const repoVpRoots = [repo, NodePath.dirname(commonDir)];
    yield* stageArtifact(dir, app, metadata, baselineId, publish, repoVpRoots);
    yield* publish(() => {
      if (pointer(dir, "current") === null) setPointer(dir, "current", baselineId);
    });
  }

  const existing = yield* io(() => readOptional(() => releaseMetadata(dir, sha)));
  const fs = yield* FileSystem.FileSystem;
  if (existing === undefined) {
    const temporary = yield* fs.makeTempDirectoryScoped({
      directory: temporaryParent,
      prefix: "hobotnica-release-",
    });
    const checkout = yield* io(() => safePath(temporary, "checkout"));
    yield* Effect.acquireRelease(
      run("git", ["worktree", "add", "--detach", checkout, sha], repo),
      () =>
        run("git", ["worktree", "remove", "--force", checkout], repo).pipe(
          Effect.ignore({ log: true }),
        ),
    );
    const store = yield* io(() => storeOptions(repo));
    const vpRoots = [checkout, repo, NodePath.dirname(commonDir)];
    yield* runVp(
      ["i", "--frozen-lockfile", "--offline", "--prefer-offline", "--", "--yes", ...store],
      checkout,
      vpRoots,
    ).pipe(
      Effect.catch(() =>
        runVp(["i", "--frozen-lockfile", "--", "--yes", ...store], checkout, vpRoots),
      ),
    );
    yield* runVp(["run", "build"], checkout, vpRoots);
    const app = NodePath.join(checkout, "apps/server");
    const metadata = (yield* io(() => readBuildMetadata(NodePath.join(app, "dist")))) ?? {
      commitSha: sha,
      artifactId: NodeCrypto.randomUUID(),
      builtAt: yield* nowIso,
      schemaVersion: yield* schemaVersionAt(repo, sha),
    };
    if (metadata.commitSha !== sha)
      return yield* failure("Build metadata does not match the detached commit.");
    yield* stageArtifact(dir, app, metadata, sha, publish, [repo, NodePath.dirname(commonDir)]);
  }
  const retired = yield* fs.makeTempDirectoryScoped({ directory: dir, prefix: ".retired-" });
  yield* publish(() => {
    releaseMetadata(dir, sha);
    setPointer(dir, "staged", pointer(dir, "current") === sha ? null : sha);
    prune(dir, sha, retired);
  });
  const active = yield* io(() => pointer(dir, "current"));
  const requested = fromCheckout ? `HEAD of ${repo}` : (from ?? "HEAD");
  yield* Console.log(
    [
      `Resolved ${requested} to commit ${sha}.`,
      existing === undefined
        ? `Built and staged ${sha} in ${dir}.`
        : `Staged ${sha} from the release already built in ${dir}.`,
      ...(active === sha
        ? [`${sha} is already the active release. Nothing to activate.`]
        : selectionReport(active, sha, baseDir)),
    ].join("\n"),
  );
}, Effect.scoped);
