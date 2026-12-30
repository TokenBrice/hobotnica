// @effect-diagnostics nodeBuiltinImport:off -- Release activation needs native filesystem, URL, and SQLite checkpoint operations.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { isLocalLoopbackHost } from "@hobotnica/shared/hostClassification";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveUpdateConfig } from "./config.ts";
import {
  CommitSha,
  type Metadata,
  ReleaseUpdateError,
  activationPath,
  assertManagedRestart,
  ensureStagedUnit,
  entrypoint,
  failure,
  installedUnitMatches,
  io,
  pointer,
  readActivation,
  releaseDirectory,
  releaseMetadata,
  releasePath,
  removeHandoffMarker,
  run,
  runningBuildMetadata,
  runningEntrypoint,
  serviceProperty,
  serviceUnit,
  setPointer,
  stagedBuildMetadata,
  systemctl,
  validateStagedRelease,
  writeActivation,
} from "./update/releaseStore.ts";
import {
  baseDirArgument,
  selectionReport,
  stage,
  stageArtifact,
  withReleaseLock,
} from "./update/stage.ts";
import {
  checkpoint,
  databasePath,
  prepareActivation,
  prepareRestoration,
  pruneRetained,
  restoreActivation,
  validateRestorable,
} from "./update/databaseBackup.ts";

export {
  ReleaseUpdateError,
  assertManagedRestart,
  runningBuildMetadata,
  stagedBuildMetadata,
  validateStagedRelease,
  stage,
  stageArtifact,
};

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
        yield* pruneRetained(config, dir);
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
      yield* pruneRetained(config, dir);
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
      yield* pruneRetained(config, dir);
    }),
  );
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
      Effect.gen(function* () {
        const accepted = yield* io(() => {
          const current = readActivation(dir);
          if (
            current?.pending !== "handoff" ||
            current.to !== activation.to ||
            current.from !== activation.from ||
            pointer(dir, "current") !== activation.to
          )
            return false;
          writeActivation(dir, { ...current, pending: "ready" });
          removeHandoffMarker(dir);
          return true;
        });
        if (accepted) yield* pruneRetained(config, dir);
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
