// @effect-diagnostics nodeBuiltinImport:off -- Release store reads native symlinks and filesystem paths.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assertNotStockT3Home, assertNotStockT3HomeSync } from "@hobotnica/shared/devHome";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as EffectPath from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { managedWorktreesDirectories } from "../../worktreesDirectory.ts";

export const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
export const ReleaseId = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|baseline-[0-9a-f]{40}-unstamped)$/),
);
export const decodeReleaseId = Schema.decodeSync(ReleaseId);
export const Metadata = Schema.Struct({
  commitSha: CommitSha,
  artifactId: Schema.String,
  builtAt: Schema.String,
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type Metadata = typeof Metadata.Type;

export const Activation = Schema.Struct({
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
export type Activation = typeof Activation.Type;

export class ReleaseUpdateError extends Schema.TaggedError<ReleaseUpdateError>()(
  "ReleaseUpdateError",
  {
    message: Schema.String,
  },
) {}

export const failure = (cause: unknown) =>
  new ReleaseUpdateError({ message: cause instanceof Error ? cause.message : String(cause) });
export const io = <A>(operation: () => A) => Effect.try({ try: operation, catch: failure });
export const promised = <A>(operation: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: failure });

export const readJson = <S extends Schema.Decoder<unknown, never>>(
  file: string,
  schema: S,
): S["Type"] => Schema.decodeUnknownSync(schema)(JSON.parse(NodeFS.readFileSync(file, "utf8")));

export const safePath = (root: string, ...parts: ReadonlyArray<string>) => {
  const target = NodePath.join(root, ...parts);
  const resolved = assertNotStockT3HomeSync(target);
  if (!target.startsWith(root + NodePath.sep) || resolved !== target) {
    throw new Error(`Refusing release path outside its expected location: ${target}`);
  }
  return resolved;
};

export const releasePath = (dir: string, sha: string) => safePath(dir, decodeReleaseId(sha));

export const privateDirectory = (directory: string) => {
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(directory, 0o700);
  return directory;
};

export const readOptional = <A>(read: () => A): A | undefined => {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

export const atomicReplace = (file: string, write: (temporary: string) => void) => {
  const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    write(temporary);
    NodeFS.renameSync(temporary, file);
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
};

export type ReleasePointerName = "current" | "previousRelease" | "staged";

export const pointer = (dir: string, name: ReleasePointerName) => {
  const sha = readOptional(() => NodeFS.readlinkSync(NodePath.join(dir, name)));
  if (sha === undefined) return null;
  releasePath(dir, sha);
  return sha;
};

export const setPointer = (dir: string, name: ReleasePointerName, sha: string | null) => {
  const file = NodePath.join(dir, name);
  if (sha === null) NodeFS.rmSync(file, { force: true });
  else atomicReplace(file, (temporary) => NodeFS.symlinkSync(sha, temporary));
};

export const unstampedBaselineId = (sha: string) => `baseline-${sha}-unstamped`;

export const releaseEntries = [
  "bin.mjs",
  "client/index.html",
  "process-launcher.mjs",
  "claude-history-worker.mjs",
];

export const releaseMetadata = (dir: string, sha: string) => {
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

export const activationPath = (dir: string) => safePath(dir, "activation.json");
export const handoffMarker = (dir: string) => safePath(dir, "handoff.pending");
export const removeHandoffMarker = (dir: string) =>
  NodeFS.rmSync(handoffMarker(dir), { force: true });
export const readActivation = (dir: string) =>
  readOptional(() => readJson(activationPath(dir), Activation));
export const writeActivation = (dir: string, activation: Activation) =>
  atomicReplace(activationPath(dir), (temporary) =>
    NodeFS.writeFileSync(temporary, JSON.stringify(activation) + "\n", { mode: 0o600, flag: "wx" }),
  );

const inside = (root: string, candidate: string) =>
  candidate === root || candidate.startsWith(root + NodePath.sep);

export const releaseDirectory = Effect.fn("ReleaseUpdate.releaseDirectory")(function* () {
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

export const capture = Effect.fn("ReleaseUpdate.capture")(function* (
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

export const run = Effect.fn("ReleaseUpdate.command")(function* (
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

export const serviceUnit = "hobotnica.service";
export const systemctl = (action: string, ...options: ReadonlyArray<string>) =>
  run("systemctl", ["--user", action, ...options, serviceUnit]);

export const serviceProperty = (key: string) =>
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

export const ensureStagedUnit = Effect.fn("ReleaseUpdate.ensureStagedUnit")(function* (
  dir: string,
) {
  const command = yield* serviceProperty("ExecStart");
  const entrypointPath = NodePath.join(dir, "current", "dist", "bin.mjs");
  if (!command.includes(entrypointPath)) {
    return yield* failure(
      "Rerun the Linux service installer to switch the unit to staged releases.",
    );
  }
});

export const installedUnitMatches = (dir: string) =>
  ensureStagedUnit(dir).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

export const readBuildMetadata = (dist: string) =>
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

export const validateStagedRelease = Effect.fn("ReleaseUpdate.validateStagedRelease")(function* (
  sha: string,
) {
  const dir = yield* releaseDirectory();
  yield* io(() => releaseMetadata(dir, sha));
  yield* ensureStagedUnit(dir);
});

/** Attempts every path before failing, so one stuck entry cannot block the rest on every pass. */
export const removeEach = (paths: ReadonlyArray<string>, remove: (path: string) => void) => {
  const failures: Array<string> = [];
  for (const path of paths) {
    try {
      remove(path);
    } catch (error) {
      failures.push(failure(error).message);
    }
  }
  if (failures.length !== 0) throw new Error(failures.join("; "));
};

const UNSTAMPED_BASELINE_PATTERN = /^baseline-[0-9a-f]{40}-unstamped$/;

const referencedReleaseIds = (dir: string, extra?: string | null) => {
  const activation = readActivation(dir);
  return new Set(
    [
      pointer(dir, "current"),
      pointer(dir, "previousRelease"),
      pointer(dir, "staged"),
      extra ?? null,
      activation?.from ?? null,
      activation?.to ?? null,
    ].filter((id): id is string => id !== null),
  );
};

export const pruneUnstampedBaselines = (
  dir: string,
  extraRetained?: string | null,
  retired?: string,
) => {
  if (!NodeFS.existsSync(dir)) return;
  const referenced = referencedReleaseIds(dir, extraRetained);
  const surplus = NodeFS.readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        UNSTAMPED_BASELINE_PATTERN.test(entry.name) &&
        !referenced.has(entry.name),
    )
    .map((entry) => releasePath(dir, entry.name));
  removeEach(surplus, (source) => {
    if (retired !== undefined) {
      NodeFS.renameSync(source, safePath(retired, NodePath.basename(source)));
    } else {
      NodeFS.rmSync(source, { recursive: true, force: true });
    }
  });
};

export const prune = (dir: string, staged: string, retired: string) => {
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
  try {
    pruneUnstampedBaselines(dir, staged, retired);
  } catch {
    // The release is already staged. The next activation or rollback retries this and logs a failure.
  }
};

export const entrypoint = (dir: string, sha: string) =>
  safePath(releasePath(dir, sha), "dist", "bin.mjs");

export const runningEntrypoint = (pid: number) => {
  const args = NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const workdir = NodeFS.realpathSync(`/proc/${pid}/cwd`);
  return NodeFS.realpathSync(NodePath.resolve(workdir, args[1] ?? ""));
};
