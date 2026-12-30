// @effect-diagnostics nodeBuiltinImport:off -- Release swaps need native symlink and SQLite backup operations.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodeWorkerThreads from "node:worker_threads";
import { lock } from "proper-lockfile";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { isLocalLoopbackHost } from "@hobotnica/shared/hostClassification";
import {
  assertNoStockSqliteHardlinkSync,
  assertNotStockT3Home,
  assertNotStockT3HomeSync,
} from "@hobotnica/shared/devHome";
import { selectCliRuntimeExternalDependencies } from "../../../../scripts/lib/cli-external-packages.ts";
import { deriveRuntimeLockfile } from "../../../../scripts/lib/stage-runtime-deps.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Console from "effect/Console";
import * as FileSystem from "effect/FileSystem";
import * as EffectPath from "effect/Path";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { managedWorktreesDirectories } from "../worktreesDirectory.ts";
import { baseDirFlag, resolveUpdateConfig } from "./config.ts";

const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const ReleaseId = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|baseline-[0-9a-f]{40}-unstamped)$/),
);
const decodeReleaseId = Schema.decodeSync(ReleaseId);
const Metadata = Schema.Struct({
  commitSha: CommitSha,
  artifactId: Schema.String,
  builtAt: Schema.String,
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
});
type Metadata = typeof Metadata.Type;

const Activation = Schema.Struct({
  from: Schema.NullOr(ReleaseId),
  to: CommitSha,
  backup: Schema.optional(
    Schema.Struct({
      from: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      to: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
  pending: Schema.Literals(["cli", "handoff", "ready"]),
  noDatabase: Schema.optional(Schema.Boolean),
});
type Activation = typeof Activation.Type;

export class ReleaseUpdateError extends Schema.TaggedError<ReleaseUpdateError>()(
  "ReleaseUpdateError",
  {
    message: Schema.String,
  },
) {}

const failure = (cause: unknown) =>
  new ReleaseUpdateError({ message: cause instanceof Error ? cause.message : String(cause) });
const io = <A>(operation: () => A) => Effect.try({ try: operation, catch: failure });
const promised = <A>(operation: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: failure });

const readJson = <S extends Schema.Decoder<unknown, never>>(file: string, schema: S): S["Type"] =>
  Schema.decodeUnknownSync(schema)(JSON.parse(NodeFS.readFileSync(file, "utf8")));

const safePath = (root: string, ...parts: ReadonlyArray<string>) => {
  const target = NodePath.join(root, ...parts);
  const resolved = assertNotStockT3HomeSync(target);
  if (!target.startsWith(root + NodePath.sep) || resolved !== target) {
    throw new Error(`Refusing release path outside its expected location: ${target}`);
  }
  return resolved;
};

const releasePath = (dir: string, sha: string) => safePath(dir, decodeReleaseId(sha));

const privateDirectory = (directory: string) => {
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(directory, 0o700);
  return directory;
};

const readOptional = <A>(read: () => A): A | undefined => {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

const atomicReplace = (file: string, write: (temporary: string) => void) => {
  const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    write(temporary);
    NodeFS.renameSync(temporary, file);
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
};

type ReleasePointerName = "current" | "previousRelease" | "staged";

const pointer = (dir: string, name: ReleasePointerName) => {
  const sha = readOptional(() => NodeFS.readlinkSync(NodePath.join(dir, name)));
  if (sha === undefined) return null;
  releasePath(dir, sha);
  return sha;
};
const setPointer = (dir: string, name: ReleasePointerName, sha: string | null) => {
  const file = NodePath.join(dir, name);
  if (sha === null) NodeFS.rmSync(file, { force: true });
  else atomicReplace(file, (temporary) => NodeFS.symlinkSync(sha, temporary));
};

const unstampedBaselineId = (sha: string) => `baseline-${sha}-unstamped`;

const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** Repeats an explicit `--base-dir` so a printed command targets the same home. */
const baseDirArgument = (baseDir: string | undefined) =>
  baseDir === undefined ? "" : ` --base-dir ${shellWord(NodePath.resolve(baseDir))}`;

const activateHint = (sha: string, baseDir: string | undefined) =>
  `Run \`hobotnica update activate${baseDirArgument(baseDir)} ${sha}\` to switch to it.`;

/** Names the active release and, when another release waits staged, the command that selects it. */
const selectionReport = (
  active: string | null,
  staged: string | null,
  baseDir: string | undefined,
) => [
  `Active release: ${active ?? "none"}.`,
  ...(staged === null || staged === active
    ? []
    : [`Staged release: ${staged}.`, activateHint(staged, baseDir)]),
];

const releaseEntries = [
  "bin.mjs",
  "client/index.html",
  "process-launcher.mjs",
  "claude-history-worker.mjs",
];

const releaseMetadata = (dir: string, sha: string) => {
  const release = releasePath(dir, sha);
  const metadata = readJson(safePath(release, "release.json"), Metadata);
  if (metadata.commitSha !== sha && sha !== unstampedBaselineId(metadata.commitSha))
    throw new Error(`Release metadata does not match ${sha}.`);
  for (const entry of releaseEntries) {
    if (!NodeFS.statSync(safePath(release, "dist", entry)).isFile()) {
      throw new Error(`Missing release entry ${entry} for ${sha}.`);
    }
  }
  return metadata;
};

const activationPath = (dir: string) => safePath(dir, "activation.json");
const handoffMarker = (dir: string) => safePath(dir, "handoff.pending");
const removeHandoffMarker = (dir: string) => NodeFS.rmSync(handoffMarker(dir), { force: true });
const readActivation = (dir: string) =>
  readOptional(() => readJson(activationPath(dir), Activation));
const writeActivation = (dir: string, activation: Activation) =>
  atomicReplace(activationPath(dir), (temporary) =>
    NodeFS.writeFileSync(temporary, JSON.stringify(activation) + "\n", { mode: 0o600, flag: "wx" }),
  );

const inside = (root: string, candidate: string) =>
  candidate === root || candidate.startsWith(root + NodePath.sep);

const releaseDirectory = Effect.fn("ReleaseUpdate.releaseDirectory")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.readServerSettingsFromDisk;
  const path = yield* EffectPath.Path;
  const home = yield* HostProcess.HomeDirectory;
  const roots = managedWorktreesDirectories(settings, config.worktreesDir, path, home);
  return yield* io(() => {
    const dir = safePath(assertNotStockT3HomeSync(config.baseDir), "releases");
    for (const worktrees of roots) {
      const root = assertNotStockT3HomeSync(worktrees);
      if (inside(root, dir) || inside(dir, root)) {
        throw new Error(`Release directory overlaps managed worktrees directory ${root}.`);
      }
    }
    return dir;
  });
});

const lockReleaseDirectory = <A, E, R>(dir: string, effect: Effect.Effect<A, E, R>) =>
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

const withReleaseLock = <A, E, R>(effect: (dir: string) => Effect.Effect<A, E, R>) =>
  releaseDirectory().pipe(Effect.flatMap((dir) => lockReleaseDirectory(dir, effect(dir))));

const capture = Effect.fn("ReleaseUpdate.capture")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;
  const result = yield* spawner.string(
    ChildProcess.make(command, args, { cwd, env, stderr: "ignore" }),
  );
  return result.trim();
});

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

const run = Effect.fn("ReleaseUpdate.command")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd?: string,
  envOverrides?: Readonly<Record<string, string | undefined>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;
  const childEnv = envOverrides === undefined ? env : { ...env, ...envOverrides };
  const exit = yield* spawner.exitCode(
    ChildProcess.make(command, args, {
      cwd,
      env: childEnv,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (exit !== 0) return yield* failure(`${command} ${args.join(" ")} exited with status ${exit}.`);
});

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

const serviceUnit = "hobotnica.service";
const systemctl = (action: string, ...options: ReadonlyArray<string>) =>
  run("systemctl", ["--user", action, ...options, serviceUnit]);

const isShutdownSignalError = (error: unknown): boolean => {
  if (!PlatformError.isPlatformError(error)) return false;
  const { reason } = error;
  if (
    reason._tag !== "Unknown" ||
    reason.module !== "ChildProcess" ||
    reason.method !== "exitCode"
  ) {
    return false;
  }
  const { cause } = reason;
  return cause instanceof Error && cause.message.includes("SIGTERM");
};

// Ignore SIGTERM in the short-lived restart client: under KillMode=control-group, systemd broadcasts
// SIGTERM to this service's cgroup as soon as the restart job is queued, before systemctl exits.
const systemctlRestartNoBlock = () =>
  run("sh", [
    "-c",
    'trap "" TERM; exec systemctl --user restart --no-block "$1"',
    "hobotnica",
    serviceUnit,
  ]).pipe(Effect.catchIf(isShutdownSignalError, () => Effect.void));

const serviceProperty = (key: string) =>
  capture("systemctl", ["--user", "show", "-p", key, "--value", serviceUnit]).pipe(
    Effect.timeout("3 seconds"),
  );

export const assertManagedRestart = Effect.fn("ReleaseUpdate.assertManagedRestart")(function* () {
  const env = yield* HostProcess.Environment;
  if (env.HOBOTNICA_SERVICE_MANAGED !== "1") {
    return yield* failure("Restart refused because HOBOTNICA_SERVICE_MANAGED is not 1.");
  }
  const pid = yield* serviceProperty("MainPID").pipe(
    Effect.mapError(() => failure("Restart refused because systemd MainPID could not be read.")),
  );
  if (pid !== String(process.pid)) {
    return yield* failure(
      `Restart refused because hobotnica.service MainPID (${pid}) differs from this server PID (${process.pid}).`,
    );
  }
});

const ensureStagedUnit = Effect.fn("ReleaseUpdate.ensureStagedUnit")(function* (dir: string) {
  const command = yield* serviceProperty("ExecStart");
  const entrypoint = NodePath.join(dir, "current", "dist", "bin.mjs");
  if (!command.includes(entrypoint)) {
    return yield* failure(
      "Rerun the Linux service installer to switch the unit to staged releases.",
    );
  }
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const readBuildMetadata = (dist: string) =>
  readOptional(() => readJson(NodePath.join(dist, "build-info.json"), Metadata));

const decodeMetadata = Schema.decodeUnknownEffect(Schema.fromJsonString(Metadata));

export const runningBuildMetadata = Effect.cached(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const json = yield* fs.readFileString(NodePath.join(import.meta.dirname, "build-info.json"));
    return yield* decodeMetadata(json);
  }).pipe(
    Effect.catchIf(
      (error) => PlatformError.isPlatformError(error) && error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.catch((cause) => Effect.logWarning(cause.message).pipe(Effect.as(undefined))),
  ),
);

// Pin the validated root for this server. Every sample still checks the current real paths,
// so replacing the home, a release or an entry with a symlink cannot redirect a read.
const releaseRoots = new WeakMap<ServerConfig.ServerConfig["Service"], string>();

export const stagedBuildMetadata = Effect.fn("ReleaseUpdate.stagedBuildMetadata")(function* (
  runningArtifactId?: string,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.gen(function* () {
    let dir = releaseRoots.get(config);
    if (dir === undefined) {
      dir = NodePath.join(yield* assertNotStockT3Home(config.baseDir), "releases");
      if ((yield* assertNotStockT3Home(dir)) !== dir) return undefined;
      releaseRoots.set(config, dir);
    }
    if ((yield* fs.realPath(NodePath.join(config.baseDir, "releases"))) !== dir) return undefined;

    const staged = yield* fs
      .readLink(NodePath.join(dir, "staged"))
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReleaseId)));
    const current = yield* fs.readLink(NodePath.join(dir, "current")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ReleaseId)),
      Effect.catchIf(
        (error) => PlatformError.isPlatformError(error) && error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (staged === current) return undefined;
    const release = NodePath.join(dir, staged);
    const file = NodePath.join(release, "release.json");
    if ((yield* fs.realPath(file)) !== file) return undefined;
    const metadata = yield* decodeMetadata(yield* fs.readFileString(file));
    if (
      metadata.artifactId === runningArtifactId ||
      (metadata.commitSha !== staged && staged !== unstampedBaselineId(metadata.commitSha))
    )
      return undefined;
    for (const entry of releaseEntries) {
      const target = NodePath.join(release, "dist", entry);
      if ((yield* fs.realPath(target)) !== target || (yield* fs.stat(target)).type !== "File")
        return undefined;
    }
    return metadata;
  }).pipe(Effect.orElseSucceed(() => undefined));
});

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
    const dependencies = selectCliRuntimeExternalDependencies(manifest.dependencies);
    // The outbound HTTP bootstrap loads undici via createRequire, outside the bundler's import graph.
    if (manifest.dependencies.undici !== undefined)
      dependencies.undici = manifest.dependencies.undici;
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

const prune = (dir: string, staged: string, retired: string) => {
  const current = pointer(dir, "current");
  const previous = pointer(dir, "previousRelease");
  const releases = NodeFS.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[0-9a-f]{40}$/.test(entry.name))
    .flatMap(({ name }) => {
      try {
        return [releaseMetadata(dir, name)];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.builtAt.localeCompare(a.builtAt));
  const ids = [previous, staged, ...releases.map(({ commitSha }) => commitSha)];
  const retained = new Set(
    [...new Set(ids)].filter((sha) => sha !== current && sha !== null).slice(0, 3),
  );
  for (const { commitSha } of releases) {
    if (commitSha !== current && !retained.has(commitSha)) {
      NodeFS.renameSync(releasePath(dir, commitSha), safePath(retired, commitSha));
    }
  }
};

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

const databasePath = (config: ServerConfig.ServerConfig["Service"]) => {
  const base = assertNotStockT3HomeSync(config.baseDir);
  const db = safePath(base, NodePath.relative(config.baseDir, config.dbPath));
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    safePath(base, NodePath.relative(base, db + suffix));
  }
  assertNoStockSqliteHardlinkSync(db);
  return db;
};

const checkpoint = (db: NodeSqlite.DatabaseSync) => {
  db.exec("PRAGMA busy_timeout = 5000");
  const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (result?.busy !== 0) throw new Error("Could not checkpoint the state database.");
};

const appliedMigration = (db: NodeSqlite.DatabaseSync) => {
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name = 'effect_sql_migrations' AND type = 'table'",
      )
      .get() === undefined
  ) {
    return 0;
  }
  return Number(
    db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get()?.id ?? 0,
  );
};

const backupPath = (config: ServerConfig.ServerConfig["Service"], from: number, to: number) => {
  const dir = safePath(assertNotStockT3HomeSync(config.baseDir), "backups");
  const backup = safePath(dir, `pre-migration-${from}-to-${to}.sqlite`);
  assertNoStockSqliteHardlinkSync(backup);
  return backup;
};

const prepareActivation = Effect.fn("ReleaseUpdate.prepareActivation")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  to: string,
  pending: "cli" | "handoff",
) {
  return yield* promised(async () => {
    const metadata = releaseMetadata(dir, to);
    const from = pointer(dir, "current");
    const dbPath = databasePath(config);
    const noDatabase = !NodeFS.existsSync(dbPath);
    let backup: Activation["backup"];
    if (!noDatabase) {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        checkpoint(db);
        const version = appliedMigration(db);
        if (version > metadata.schemaVersion) {
          throw new Error(
            `Release ${to} supports migration ${metadata.schemaVersion}, but the database is at ${version}. Use update rollback to restore the matching backup.`,
          );
        }
        if (version < metadata.schemaVersion) {
          const file = backupPath(config, version, metadata.schemaVersion);
          privateDirectory(NodePath.dirname(file));
          const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
          try {
            NodeFS.closeSync(NodeFS.openSync(temporary, "wx", 0o600));
            await NodeSqlite.backup(db, temporary);
            NodeFS.renameSync(temporary, file);
            backup = { from: version, to: metadata.schemaVersion };
          } finally {
            NodeFS.rmSync(temporary, { force: true });
          }
        }
      } finally {
        db.close();
      }
    }
    const existing = readActivation(dir);
    if (
      pending === "handoff" &&
      existing?.pending !== "ready" &&
      NodeFS.existsSync(handoffMarker(dir))
    ) {
      throw new Error("An unresolved handoff marker already exists.");
    }
    const activation: Activation = {
      from,
      to,
      pending,
      ...(backup === undefined ? {} : { backup }),
      ...(noDatabase ? { noDatabase: true } : {}),
    };
    if (pending === "handoff" && existing?.pending === "ready") removeHandoffMarker(dir);
    writeActivation(dir, activation);
    setPointer(dir, "previousRelease", from);
    if (pending === "handoff")
      NodeFS.writeFileSync(handoffMarker(dir), "", { mode: 0o600, flag: "wx" });
    setPointer(dir, "current", to);
    const staged = pointer(dir, "staged");
    if (staged === to || staged === from) setPointer(dir, "staged", null);
    return { activation, metadata };
  });
});

// Keep PRAGMA integrity_check off the main thread so proper-lockfile lease heartbeats never stall.
const verifyBackupInWorker = (backup: string, expectedFrom: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const url = NodeURL.pathToFileURL(backup);
    url.searchParams.set("immutable", "1");
    const worker = new NodeWorkerThreads.Worker(
      `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const db = new DatabaseSync(workerData.url, { readOnly: true });
try {
  const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE name = 'effect_sql_migrations' AND type = 'table'")
    .get();
  const migration = hasTable === undefined
    ? 0
    : Number(db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get()?.id ?? 0);
  parentPort.postMessage({ ok: integrity === "ok" && migration === workerData.expectedFrom });
} finally {
  db.close();
}
`,
      { eval: true, workerData: { url: url.href, expectedFrom } },
    );
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onAbort = () => {
      void worker.terminate();
      finish(new Error("Backup integrity check was cancelled."));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (result: { readonly ok?: boolean }) => {
      if (result.ok === true) finish();
      else finish(new Error(`The pre-migration backup is invalid: ${backup}.`));
    });
    worker.once("error", (error) =>
      finish(error instanceof Error ? error : new Error(String(error))),
    );
    worker.once("exit", (code) => {
      if (!settled) {
        finish(new Error(`Backup integrity check failed with exit code ${code}: ${backup}.`));
      }
    });
  });

const validateRestorable = Effect.fn("ReleaseUpdate.validateRestorable")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  activation: Activation,
) {
  const { previous, backup, expectedFrom } = yield* io(() => {
    const { from, to } = activation;
    const previous = from === null ? null : releaseMetadata(dir, from);
    const selected = pointer(dir, "current");
    if (selected !== to) {
      if (selected !== from || activation.pending === "ready") {
        throw new Error("The active release differs from the recorded activation.");
      }
      return { previous, backup: undefined, expectedFrom: undefined };
    }
    const backup =
      activation.backup === undefined
        ? undefined
        : backupPath(config, activation.backup.from, activation.backup.to);
    if (backup !== undefined) {
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sidecar = safePath(NodePath.dirname(backup), NodePath.basename(backup) + suffix);
        if (NodeFS.existsSync(sidecar)) throw new Error(`Unexpected backup sidecar: ${sidecar}.`);
      }
    }
    return { previous, backup, expectedFrom: activation.backup?.from };
  });
  if (backup !== undefined && expectedFrom !== undefined) {
    yield* promised((signal) => verifyBackupInWorker(backup, expectedFrom, signal));
  }
  return { previous, backup };
});

type RestorableValidation = {
  readonly previous: Metadata | null;
  readonly backup: string | undefined;
};

const prepareRestoration = (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  activation: Activation,
  forceBackup: boolean,
  { previous, backup }: RestorableValidation,
) => {
  const { from, to } = activation;
  const selected = pointer(dir, "current");
  if (selected !== to) {
    if (selected !== from || activation.pending === "ready") {
      throw new Error("The active release differs from the recorded activation.");
    }
    const clearPrevious = pointer(dir, "previousRelease") === from;
    return () => {
      if (clearPrevious) setPointer(dir, "previousRelease", null);
      removeHandoffMarker(dir);
      NodeFS.rmSync(activationPath(dir), { force: true });
      return previous;
    };
  }
  const dbPath = databasePath(config);
  const clearStaged = pointer(dir, "staged") === from;
  const restoreDatabase = backup !== undefined || (activation.noDatabase === true && forceBackup);
  const files = ["", "-wal", "-shm", "-journal"].map((suffix) => dbPath + suffix);
  if (restoreDatabase) {
    const candidates = files.filter((file) => NodeFS.existsSync(file));
    if (candidates.length !== 0) {
      const diagnostic = NodeFS.mkdtempSync(`${dbPath}.failed-`);
      for (const file of candidates) {
        assertNoStockSqliteHardlinkSync(file);
        const copy = NodePath.join(diagnostic, NodePath.basename(file));
        NodeFS.copyFileSync(file, copy, NodeFS.constants.COPYFILE_EXCL);
        NodeFS.chmodSync(copy, 0o600);
      }
    }
  } else if (previous !== null && NodeFS.existsSync(dbPath)) {
    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const schemaVersion = appliedMigration(db);
      if (schemaVersion > previous.schemaVersion)
        throw new Error(`Rollback requires the pre-migration backup for schema ${schemaVersion}.`);
    } finally {
      db.close();
    }
  }
  let stagedDb: string | undefined;
  if (backup !== undefined) {
    const temporary = `${dbPath}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      NodeFS.copyFileSync(backup, temporary, NodeFS.constants.COPYFILE_EXCL);
      NodeFS.chmodSync(temporary, 0o600);
      stagedDb = temporary;
    } catch (error) {
      NodeFS.rmSync(temporary, { force: true });
      throw error;
    }
  }
  return () => {
    try {
      if (stagedDb !== undefined) {
        NodeFS.renameSync(stagedDb, dbPath);
        for (const sidecar of files.slice(1)) NodeFS.rmSync(sidecar, { force: true });
      } else if (restoreDatabase) {
        for (const file of files) NodeFS.rmSync(file, { force: true });
      }
    } finally {
      if (stagedDb !== undefined) NodeFS.rmSync(stagedDb, { force: true });
    }
    setPointer(dir, "current", from);
    setPointer(dir, "previousRelease", null);
    if (clearStaged) setPointer(dir, "staged", null);
    removeHandoffMarker(dir);
    NodeFS.rmSync(activationPath(dir), { force: true });
    return previous;
  };
};

const restoreActivation = Effect.fn("ReleaseUpdate.restoreActivation")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  activation: Activation,
) {
  const restorable = yield* validateRestorable(config, dir, activation);
  return yield* io(() => prepareRestoration(config, dir, activation, true, restorable)());
});

const entrypoint = (dir: string, sha: string) => safePath(releasePath(dir, sha), "dist", "bin.mjs");

const runningEntrypoint = (pid: number) => {
  const args = NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const workdir = NodeFS.realpathSync(`/proc/${pid}/cwd`);
  return NodeFS.realpathSync(NodePath.resolve(workdir, args[1] ?? ""));
};

const awaitReadiness = Effect.fn("ReleaseUpdate.awaitReadiness")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  metadata: Metadata,
  releaseId: string,
  options: {
    readonly migrating: boolean;
    readonly managed: boolean;
    readonly expectedPid?: number;
  },
) {
  const expectedEntry = entrypoint(dir, releaseId);
  const check = Effect.gen(function* () {
    const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (
      Option.isNone(runtime) ||
      (options.expectedPid !== undefined && runtime.value.pid !== options.expectedPid)
    ) {
      return false;
    }
    const state = runtime.value;
    if (state.buildInfo !== undefined && state.buildInfo.artifactId !== metadata.artifactId)
      return false;
    if (
      !(yield* io(() => runningEntrypoint(state.pid) === expectedEntry).pipe(
        Effect.orElseSucceed(() => false),
      ))
    ) {
      return false;
    }
    const url = yield* io(
      () => new NodeURL.URL("/.well-known/hobotnica/environment", state.origin),
    );
    if (url.protocol !== "http:" || !isLocalLoopbackHost(url.hostname)) {
      return yield* failure("Release readiness requires a loopback HTTP origin.");
    }
    const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
    const probe = HttpClient.get(url).pipe(
      Effect.flatMap((response) => response.arrayBuffer.pipe(Effect.as(response.status === 200))),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => false),
    );
    return yield* Option.isSome(httpClient)
      ? probe.pipe(Effect.provideService(HttpClient.HttpClient, httpClient.value))
      : probe.pipe(Effect.provide(FetchHttpClient.layer));
  });
  return yield* Effect.gen(function* () {
    while (!(yield* check)) {
      if (options.managed) {
        const state = yield* serviceProperty("ActiveState").pipe(Effect.orElseSucceed(() => ""));
        const subState =
          state === "activating"
            ? yield* serviceProperty("SubState").pipe(Effect.orElseSucceed(() => ""))
            : "";
        if (state === "failed" || subState === "auto-restart") {
          return yield* failure(`Release ${metadata.commitSha} service failed before readiness.`);
        }
      }
      yield* Effect.sleep("250 millis");
    }
  }).pipe(
    Effect.timeout(options.migrating ? "600 seconds" : "90 seconds"),
    Effect.catchTags({
      TimeoutError: () =>
        Effect.fail(failure(`Release ${metadata.commitSha} failed HTTP readiness.`)),
    }),
  );
});

const waitForRelease = Effect.fn("ReleaseUpdate.waitForRelease")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  metadata: Metadata,
  managed: boolean,
  releaseId = metadata.commitSha,
  migrating = false,
) {
  if (managed) {
    yield* systemctl("start", "--no-block");
    return yield* awaitReadiness(config, dir, metadata, releaseId, { migrating, managed });
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const node = yield* HostProcess.ExecutablePath;
  const env = yield* HostProcess.Environment;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [
        entrypoint(dir, releaseId),
        "serve",
        "--host",
        "127.0.0.1",
        "--no-browser",
        "--base-dir",
        config.baseDir,
      ],
      {
        cwd: releasePath(dir, releaseId),
        env: { ...env, HOBOTNICA_SERVICE_MANAGED: "0" },
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  yield* Effect.raceFirst(
    awaitReadiness(config, dir, metadata, releaseId, {
      migrating,
      managed,
      expectedPid: child.pid,
    }),
    child.exitCode.pipe(
      Effect.flatMap((code) =>
        Effect.fail(failure(`Release exited before readiness (status ${code}).`)),
      ),
    ),
  );
  // Closing the scope kills a child it still references, so release the verified server first.
  yield* Effect.asVoid(child.unref);
}, Effect.scoped);

const installedUnitMatches = (dir: string) =>
  ensureStagedUnit(dir).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const stopManagedRelease = Effect.fn("ReleaseUpdate.stopManagedRelease")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
) {
  const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  const managed = yield* installedUnitMatches(dir);
  if (Option.isSome(runtime)) {
    if (!managed || String(runtime.value.pid) !== (yield* serviceProperty("MainPID"))) {
      return yield* failure(
        "Stop the server for this home or switch its service to staged releases before changing the active release.",
      );
    }
  }
  let wasRunning = Option.isSome(runtime);
  if (managed) {
    if (!wasRunning) {
      const activeState = yield* serviceProperty("ActiveState").pipe(
        Effect.orElseSucceed(() => ""),
      );
      wasRunning =
        activeState === "active" || activeState === "activating" || activeState === "reloading";
    }
    yield* systemctl("stop");
  }
  return { managed, wasRunning };
});

const withDatabaseOwnership = <A, E, R>(
  config: ServerConfig.ServerConfig["Service"],
  operation: Effect.Effect<A, E, R>,
) =>
  ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
    Effect.andThen(operation),
    Effect.scoped,
  );

export const activate = Effect.fn("ReleaseUpdate.activate")(function* (
  sha: string,
  baseDir?: string,
) {
  const config = yield* ServerConfig.ServerConfig;
  return yield* withReleaseLock((dir) =>
    Effect.gen(function* () {
      yield* io(() => releaseMetadata(dir, sha));
      // An interrupted activation already moved `current`, so check it before reporting success.
      const existing = yield* io(() => readActivation(dir));
      if (existing !== undefined && existing.pending !== "ready") {
        return yield* failure(
          `An activation of ${existing.to} is still pending. Run \`hobotnica update rollback${baseDirArgument(baseDir)}\` to recover it.`,
        );
      }
      const current = yield* io(() => pointer(dir, "current"));
      if (current === sha) {
        const staged = yield* io(() => pointer(dir, "staged"));
        return yield* Console.log(
          [
            `${sha} is already the active release.`,
            ...selectionReport(current, staged, baseDir),
          ].join("\n"),
        );
      }
      const { managed, wasRunning } = yield* stopManagedRelease(config, dir);
      const { activation, metadata } = yield* withDatabaseOwnership(
        config,
        prepareActivation(config, dir, sha, "cli"),
      ).pipe(
        Effect.tapError(() =>
          managed && wasRunning && current !== null
            ? systemctl("start", "--no-block").pipe(Effect.ignore({ log: true }))
            : Effect.void,
        ),
      );
      const boot = yield* Effect.result(
        waitForRelease(config, dir, metadata, managed, sha, activation.backup !== undefined),
      );
      if (boot._tag === "Failure") {
        if (managed) yield* systemctl("stop");
        const previous = yield* withDatabaseOwnership(
          config,
          restoreActivation(config, dir, activation),
        );
        if (managed) yield* systemctl("reset-failed").pipe(Effect.ignore());
        if (previous !== null)
          yield* waitForRelease(config, dir, previous, managed, activation.from ?? undefined);
        return yield* failure(
          `${boot.failure.message} The previous release selection and database were restored.`,
        );
      }
      yield* io(() => writeActivation(dir, { ...activation, pending: "ready" }));
      const staged = yield* io(() => pointer(dir, "staged"));
      yield* Console.log(
        [
          `Activated ${sha} (previously ${current ?? "none"}).`,
          ...selectionReport(sha, staged, baseDir),
        ].join("\n"),
      );
    }),
  );
});

export const rollback = Effect.fn("ReleaseUpdate.rollback")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return yield* withReleaseLock((dir) =>
    Effect.gen(function* () {
      const activation = yield* io(() => readActivation(dir));
      if (activation === undefined) return yield* failure("There is no recorded previous release.");
      const restorable = yield* validateRestorable(config, dir, activation);
      const current = yield* io(() => pointer(dir, "current"));
      const { managed, wasRunning } = yield* stopManagedRelease(config, dir);
      let restoring = false;
      const previous = yield* withDatabaseOwnership(
        config,
        io(() => {
          const restore = prepareRestoration(
            config,
            dir,
            activation,
            activation.pending !== "ready",
            restorable,
          );
          restoring = true;
          return restore();
        }),
      ).pipe(
        Effect.tapError(() =>
          managed && wasRunning && current !== null && !restoring
            ? systemctl("start", "--no-block").pipe(Effect.ignore({ log: true }))
            : Effect.void,
        ),
      );
      if (managed) yield* systemctl("reset-failed").pipe(Effect.ignore());
      if (previous !== null) {
        yield* waitForRelease(config, dir, previous, managed, activation.from ?? undefined);
        yield* Console.log(`Rolled back to ${previous.commitSha}.`);
      }
    }),
  );
});

export const validateStagedRelease = Effect.fn("ReleaseUpdate.validateStagedRelease")(function* (
  sha: string,
) {
  const dir = yield* releaseDirectory();
  yield* io(() => releaseMetadata(dir, sha));
  yield* ensureStagedUnit(dir);
});

// The caller owns the server lock and holds the orchestration admission fence.
export const restartAfterDrain = Effect.fn("ReleaseUpdate.restartAfterDrain")(function* (
  sha: string | null,
) {
  yield* assertManagedRestart();
  yield* systemctl("reset-failed");
  const config = yield* ServerConfig.ServerConfig;
  const restartCurrent = io(() => {
    const db = new NodeSqlite.DatabaseSync(databasePath(config));
    try {
      checkpoint(db);
    } finally {
      db.close();
    }
  }).pipe(Effect.andThen(systemctlRestartNoBlock()));
  if (sha === null) return yield* restartCurrent;
  return yield* withReleaseLock((dir) =>
    Effect.gen(function* () {
      yield* ensureStagedUnit(dir);
      const existing = yield* io(() => readActivation(dir));
      if (existing !== undefined && existing.pending !== "ready")
        return yield* failure("An activation is already pending.");
      const current = yield* io(() => pointer(dir, "current"));
      if (current === null)
        return yield* failure("Install a baseline release before activating a staged build.");
      if (current === sha) return yield* restartCurrent;
      const previousStaged = yield* io(() => pointer(dir, "staged"));
      const { activation } = yield* prepareActivation(config, dir, sha, "handoff");
      yield* systemctlRestartNoBlock().pipe(
        Effect.tapError(() =>
          io(() => {
            removeHandoffMarker(dir);
            setPointer(dir, "current", activation.from);
            setPointer(dir, "previousRelease", existing?.from ?? null);
            setPointer(dir, "staged", previousStaged);
            if (existing === undefined) NodeFS.rmSync(activationPath(dir), { force: true });
            else writeActivation(dir, existing);
          }),
        ),
      );
    }),
  );
});

export const checkHandoff = Effect.fn("ReleaseUpdate.checkHandoff")(function* (recover: boolean) {
  const config = yield* ServerConfig.ServerConfig;
  const dir = yield* releaseDirectory();
  const activation = yield* io(() => readActivation(dir));
  if (!recover && activation?.pending === "ready") {
    return yield* withReleaseLock(() =>
      io(() => {
        const current = readActivation(dir);
        if (current?.pending === "ready" && pointer(dir, "current") === current.to) {
          removeHandoffMarker(dir);
        }
      }),
    );
  }
  if (activation?.pending !== "handoff") return;
  if (recover) {
    yield* withReleaseLock(() =>
      Effect.gen(function* () {
        const current = yield* io(() => readActivation(dir));
        if (current?.pending !== "handoff") return;
        yield* withDatabaseOwnership(config, restoreActivation(config, dir, current));
      }),
    );
  } else {
    const metadata = yield* io(() => releaseMetadata(dir, activation.to));
    yield* awaitReadiness(config, dir, metadata, activation.to, {
      migrating: activation.backup !== undefined,
      managed: true,
    });
    yield* withReleaseLock(() =>
      io(() => {
        const current = readActivation(dir);
        if (
          current?.pending !== "handoff" ||
          current.to !== activation.to ||
          current.from !== activation.from ||
          pointer(dir, "current") !== activation.to
        )
          return;
        writeActivation(dir, { ...current, pending: "ready" });
        removeHandoffMarker(dir);
      }),
    );
  }
});

const inUpdateHome = Effect.fn("ReleaseUpdate.inUpdateHome")(function* <A, E, R>(
  program: Effect.Effect<A, E, R>,
  baseDir: Option.Option<string>,
) {
  const config = yield* resolveUpdateConfig({ baseDir });
  if (config.devUrl !== undefined)
    return yield* failure("Staged releases require a production-mode Hobotnica home.");
  return yield* program.pipe(Effect.provideService(ServerConfig.ServerConfig, config));
});

export const updateCommand = Command.make("update").pipe(
  Command.withDescription("Stage, activate, or roll back local releases."),
  Command.withSubcommands([
    Command.make(
      "stage",
      {
        baseDir: baseDirFlag,
        from: Flag.String("from").pipe(Flag.optional),
      },
      ({ baseDir, from }) =>
        inUpdateHome(stage(Option.getOrUndefined(from), Option.getOrUndefined(baseDir)), baseDir),
    ),
    Command.make(
      "activate",
      {
        baseDir: baseDirFlag,
        sha: Argument.String("sha").pipe(Argument.withSchema(CommitSha)),
      },
      ({ baseDir, sha }) => inUpdateHome(activate(sha, Option.getOrUndefined(baseDir)), baseDir),
    ),
    Command.make("rollback", { baseDir: baseDirFlag }, ({ baseDir }) =>
      inUpdateHome(rollback(), baseDir),
    ),
    Command.make("check-handoff", {}, () => inUpdateHome(checkHandoff(false), Option.none())).pipe(
      Command.unlisted,
    ),
    Command.make("recover-handoff", {}, () => inUpdateHome(checkHandoff(true), Option.none())).pipe(
      Command.unlisted,
    ),
  ]),
);
