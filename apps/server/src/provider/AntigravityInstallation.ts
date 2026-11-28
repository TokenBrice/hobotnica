import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import {
  ProviderDriverKind,
  type ProviderInstallState,
  type ServerProviderCompatibilityAdvisory,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveCommandPath } from "@hobotnica/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { lock } from "proper-lockfile";

import * as ServerConfig from "../config.ts";
import * as ModelManifest from "./ModelManifest.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const RECORD_MAX_BYTES = 8 * 1024;
const RELEASE_RECORD = ".install-complete.json";
const OFFLINE_INSTALL_DETAIL =
  "Online Antigravity runtime downloads are disabled in Hobotnica. Install the Antigravity CLI locally (agy) or configure a custom executable path.";

const ReleaseId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const ActiveRelease = Schema.Struct({ releaseId: ReleaseId });
const InstalledRelease = Schema.Struct({
  releaseId: ReleaseId,
  version: Schema.String,
  executable: Schema.Struct({ name: Schema.String, bytes: Schema.Number }),
});
const decodeInstalledRelease = Schema.decodeEffect(Schema.fromJsonString(InstalledRelease));

export class AntigravityInstallationError extends Schema.TaggedError<AntigravityInstallationError>()(
  "AntigravityInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}
const isInstallationError = Schema.is(AntigravityInstallationError);

export interface AntigravityExecutable {
  readonly executablePath: string;
  readonly source: "override" | "managed" | "path";
  readonly version: string | null;
  readonly managedVersionDirectory: string | null;
}

interface AntigravityInstallationService {
  readonly managedDirectory: string;
  readonly resolve: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError>;
  /** Hold the lease until the spawned process has exited. */
  readonly acquire: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError, Scope.Scope>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  readonly start: Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, AntigravityInstallationError>;
}

export class AntigravityInstallation extends Context.Service<
  AntigravityInstallation,
  AntigravityInstallationService
>()("hobotnica/provider/AntigravityInstallation") {
  static readonly layer = Layer.effect(
    AntigravityInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeAntigravityInstallation({ baseDir: config.baseDir });
    }),
  );
}

export interface AntigravityInstallationOptions {
  readonly baseDir: string;
}

const installationError = (operation: string, detail: string, cause?: unknown) =>
  new AntigravityInstallationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

function isAntigravityCli(...candidates: ReadonlyArray<string>) {
  return candidates.some((candidate) =>
    /^(?:agy|antigravity)(?:\.(?:exe|cmd|bat))?$/iu.test(candidate.split(/[\\/]/u).at(-1) ?? ""),
  );
}

export const makeAntigravityInstallation = Effect.fn("AntigravityInstallation.make")(function* (
  options: AntigravityInstallationOptions,
) {
  const manifestService = yield* ModelManifest.ModelManifest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const cliExecutableName = platform === "win32" ? "agy.exe" : "antigravity";
  const managedDirectory = path.join(
    options.baseDir,
    "tools",
    "antigravity-acp",
    `${platform}-${arch}`,
  );
  const versionsDirectory = path.join(managedDirectory, "versions");
  const activePath = path.join(managedDirectory, "active.json");
  // Windows briefly keeps handles on fresh runtime files after taskkill or an antivirus scan; retry for up to 10 seconds.
  const retryWhileWindowsHoldsHandles = <A, R>(effect: Effect.Effect<A, PlatformError, R>) =>
    effect.pipe(
      Effect.retry({
        times: platform === "win32" ? 40 : 0,
        schedule: Schedule.spaced("250 millis"),
        while: (error) =>
          error.reason._tag === "PermissionDenied" ||
          error.reason._tag === "Busy" ||
          error.reason._tag === "Unknown",
      }),
    );
  const gate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  });

  const compatibility = Effect.fn("AntigravityInstallation.compatibility")(function* (
    version: string,
  ) {
    return ModelManifest.providerCompatibility(yield* manifestService.current, DRIVER, version);
  });
  const isWithdrawn = Effect.fn("AntigravityInstallation.isWithdrawn")(function* (version: string) {
    const status = (yield* compatibility(version))?.status;
    return status === "broken" || status === "unsupported";
  });

  const readRecord = Effect.fn("AntigravityInstallation.readRecord")(function* <A>(
    filePath: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(filePath);
    if (info.type !== "File" || Number(info.size) > RECORD_MAX_BYTES) {
      return yield* installationError(
        "resolve",
        "The managed runtime record is invalid. Remove it or install the agy CLI locally.",
      );
    }
    const contents = yield* fs.readFileString(filePath);
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(contents);
  });

  const executableFile = Effect.fn("AntigravityInstallation.executableFile")(function* (
    filePath: string,
    bytes?: number,
  ) {
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    return (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (bytes === undefined || Number(info.value.size) === bytes) &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    );
  });

  const isSymlink = Effect.fn("AntigravityInstallation.isSymlink")(function* (filePath: string) {
    return yield* fs.readLink(filePath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

  const isInsideDirectory = Effect.fn("AntigravityInstallation.isInsideDirectory")(function* (
    targetPath: string,
    rootDirectory: string,
  ) {
    const realRoot = yield* fs.realPath(rootDirectory).pipe(Effect.option);
    const realTarget = yield* fs.realPath(targetPath).pipe(Effect.option);
    if (Option.isNone(realRoot) || Option.isNone(realTarget)) return false;
    return (
      realTarget.value === realRoot.value ||
      realTarget.value.startsWith(`${realRoot.value}${path.sep}`)
    );
  });

  const hasSymlinkedManagedRoot = Effect.gen(function* () {
    return (yield* isSymlink(managedDirectory)) || (yield* isSymlink(versionsDirectory));
  });

  const ensureRealManagedRoot = Effect.fn("AntigravityInstallation.ensureRealManagedRoot")(
    function* (operation: "activate" | "resolve") {
      if (yield* hasSymlinkedManagedRoot) {
        return yield* installationError(
          operation,
          "The managed Antigravity directory is a symbolic link. Remove it or set a custom executable path.",
        );
      }
    },
  );

  const isLockContentionError = (cause: unknown) =>
    isInstallationError(cause) &&
    Predicate.isObject(cause.cause) &&
    Predicate.hasProperty(cause.cause, "code") &&
    cause.cause.code === "ELOCKED";

  // Prevent the native CLI auto-updater from staging and replacing the managed binary in place.
  const lockReleaseDirectory = Effect.fn("AntigravityInstallation.lockReleaseDirectory")(function* (
    directory: string,
    executablePath: string,
    strict: boolean,
  ) {
    if (platform === "win32") return;
    const recordPath = path.join(directory, RELEASE_RECORD);
    const apply = Effect.gen(function* () {
      if (
        (yield* hasSymlinkedManagedRoot) ||
        (yield* isSymlink(directory)) ||
        (yield* isSymlink(executablePath)) ||
        (yield* isSymlink(recordPath)) ||
        !(yield* isInsideDirectory(directory, versionsDirectory)) ||
        !(yield* isInsideDirectory(executablePath, directory)) ||
        !(yield* isInsideDirectory(recordPath, directory))
      ) {
        return yield* installationError(
          "activate",
          "The managed Antigravity runtime contains an unexpected symbolic link.",
        );
      }
      yield* fs.chmod(executablePath, 0o555);
      yield* fs.chmod(recordPath, 0o400);
      yield* fs.chmod(directory, 0o500);
    });
    if (strict) {
      yield* apply;
    } else {
      yield* apply.pipe(Effect.ignore);
    }
  });

  const unlockDirectoryTree = Effect.fn("AntigravityInstallation.unlockDirectoryTree")(function* (
    directory: string,
  ): Effect.fn.Return<void> {
    if (platform === "win32") return;
    if (
      (yield* hasSymlinkedManagedRoot) ||
      (yield* isSymlink(directory)) ||
      !(yield* isInsideDirectory(directory, managedDirectory))
    ) {
      return;
    }
    const info = yield* fs.stat(directory).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") return;
    yield* fs.chmod(directory, 0o700).pipe(Effect.ignore);
    const entries = yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries) {
      const entryPath = path.join(directory, entry);
      if (yield* isSymlink(entryPath)) continue;
      const entryInfo = yield* fs.stat(entryPath).pipe(Effect.option);
      if (Option.isSome(entryInfo) && entryInfo.value.type === "Directory") {
        yield* unlockDirectoryTree(entryPath);
      }
    }
  });

  const removeReleaseDirectory = Effect.fn("AntigravityInstallation.removeReleaseDirectory")(
    function* (directory: string) {
      yield* unlockDirectoryTree(directory);
      yield* fs
        .remove(directory, { recursive: true, force: true })
        .pipe(retryWhileWindowsHoldsHandles);
    },
  );

  // Serialize resolve, pruning, and removal across server instances sharing managedDirectory.
  // Locking managedDirectory places the lock directory beside it so remove() can delete managedDirectory safely.
  const withManagedLock = <A, E, R>(
    operation: "activate" | "remove" | "resolve",
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | AntigravityInstallationError, R> =>
    Effect.scoped(
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            lock(managedDirectory, {
              realpath: false,
              stale: 30_000,
              update: 10_000,
              retries: { retries: 60, minTimeout: 25, maxTimeout: 150 },
              onCompromised: () => {},
            }),
          catch: (cause) =>
            installationError(
              operation,
              Predicate.isObject(cause) &&
                Predicate.hasProperty(cause, "code") &&
                cause.code === "ELOCKED"
                ? "Another Antigravity operation is already in progress. Try again."
                : "Could not lock the managed Antigravity directory. Try again.",
              cause,
            ),
        }),
        (release) => Effect.promise(() => release().catch(() => undefined)),
      ).pipe(Effect.andThen(effect)),
    );

  const inspectManagedFile = Effect.fn("AntigravityInstallation.inspectManagedFile")(function* (
    filePath: string,
    expectedBytes: number,
  ) {
    if (yield* isSymlink(filePath)) return "incomplete" as const;
    const info = yield* fs.stat(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (
      info === null ||
      info.type !== "File" ||
      (platform !== "win32" && (info.mode & 0o111) === 0)
    ) {
      return "incomplete" as const;
    }
    return Number(info.size) === expectedBytes ? ("ok" as const) : ("changed" as const);
  });

  const inspectRelease = Effect.fn("AntigravityInstallation.inspectRelease")(function* (
    releaseId: string,
  ) {
    const incomplete = () =>
      ({
        _tag: "repairable",
        error: installationError(
          "resolve",
          "The managed Antigravity runtime is incomplete. Remove it or install the agy CLI locally.",
        ),
      }) as const;
    const invalidRecord = (cause?: unknown) =>
      ({
        _tag: "repairable",
        error: installationError(
          "resolve",
          "The managed runtime record is invalid. Remove it or install the agy CLI locally.",
          cause,
        ),
      }) as const;
    if (yield* hasSymlinkedManagedRoot) return incomplete();
    const directory = path.join(versionsDirectory, releaseId);
    if (yield* isSymlink(directory)) return incomplete();
    const directoryInfo = yield* fs.stat(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (directoryInfo === null || directoryInfo.type !== "Directory") return incomplete();
    const recordPath = path.join(directory, RELEASE_RECORD);
    if (yield* isSymlink(recordPath)) return incomplete();
    const recordInfo = yield* fs.stat(recordPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (recordInfo === null) return incomplete();
    if (recordInfo.type !== "File" || Number(recordInfo.size) > RECORD_MAX_BYTES) {
      return invalidRecord();
    }
    const readResult = yield* fs.readFileString(recordPath).pipe(
      Effect.map((contents) => ({ _tag: "ok" as const, contents })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ _tag: "missing" as const }),
      ),
      Effect.catchIf(
        (error) => error.reason._tag === "PermissionDenied",
        (error) => Effect.succeed({ _tag: "unreadable" as const, error }),
      ),
    );
    if (readResult._tag === "missing") return incomplete();
    if (readResult._tag === "unreadable") return invalidRecord(readResult.error);
    const decoded = yield* decodeInstalledRelease(readResult.contents).pipe(Effect.option);
    if (Option.isNone(decoded)) return invalidRecord();
    const record = decoded.value;
    if (record.releaseId === releaseId && record.executable.name !== cliExecutableName) {
      return {
        _tag: "repairable" as const,
        error: installationError(
          "resolve",
          `Antigravity ${record.version} predates the Antigravity CLI and no longer works with this Hobotnica release. Install a newer agy CLI locally.`,
        ),
      };
    }
    if (
      record.releaseId !== releaseId ||
      !Number.isSafeInteger(record.executable.bytes) ||
      record.executable.bytes <= 0 ||
      !record.version.trim()
    ) {
      return incomplete();
    }
    const executablePath = path.join(directory, record.executable.name);
    const executableStatus = yield* inspectManagedFile(executablePath, record.executable.bytes);
    if (executableStatus === "incomplete") return incomplete();
    if (executableStatus === "changed") {
      return {
        _tag: "repairable" as const,
        error: installationError(
          "resolve",
          "The managed Antigravity runtime changed on disk. Remove it or install the agy CLI locally.",
        ),
      };
    }
    return {
      _tag: "valid" as const,
      executable: {
        executablePath,
        source: "managed" as const,
        version: record.version,
        managedVersionDirectory: directory,
      } satisfies AntigravityExecutable,
    };
  });

  const completedRelease = Effect.fn("AntigravityInstallation.completedRelease")(function* (
    releaseId: string,
  ) {
    const inspected = yield* inspectRelease(releaseId);
    if (inspected._tag === "repairable") return yield* inspected.error;
    return inspected.executable;
  });

  const isManagedVersionCandidate = Effect.fn("AntigravityInstallation.isManagedVersionCandidate")(
    function* (executablePath: string) {
      const realVersions = yield* fs.realPath(versionsDirectory).pipe(Effect.option);
      const directory = path.dirname(executablePath);
      return (
        Option.isSome(realVersions) &&
        path.dirname(directory) === realVersions.value &&
        /^[a-f0-9]{64}$/u.test(path.basename(directory))
      );
    },
  );

  const fromExternal = Effect.fn("AntigravityInstallation.fromExternal")(function* (
    candidate: string,
    source: "override" | "path",
  ) {
    if (!(yield* executableFile(candidate))) return null;
    const executablePath = yield* fs.realPath(candidate);
    const directory = path.dirname(executablePath);
    if (yield* isManagedVersionCandidate(executablePath)) {
      const installed = yield* completedRelease(path.basename(directory));
      return { ...installed, source };
    }
    // Keep launcher symlinks intact: version-manager shims dispatch by their invoked name.
    if (!isAntigravityCli(candidate, executablePath)) return null;
    return {
      executablePath: candidate,
      source,
      version: null,
      managedVersionDirectory: null,
    } satisfies AntigravityExecutable;
  });

  // Resolve a verified external CLI outside versions/ without taking the managed lock, so a
  // read-only managed parent does not block unrelated external executables.
  const findVerifiedExternal = Effect.fn("AntigravityInstallation.findVerifiedExternal")(function* (
    candidates: ReadonlyArray<string>,
    source: "override" | "path",
  ) {
    for (const candidate of candidates) {
      if (!(yield* executableFile(candidate))) continue;
      const resolved = yield* fs.realPath(candidate).pipe(Effect.option);
      if (Option.isNone(resolved)) return null;
      const executablePath = resolved.value;
      if (yield* isManagedVersionCandidate(executablePath)) return null;
      if (isAntigravityCli(candidate, executablePath)) {
        return {
          executablePath: candidate,
          source,
          version: null,
          managedVersionDirectory: null,
        } satisfies AntigravityExecutable;
      }
    }
    return null;
  });

  const commandPath = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.map((resolved) => (resolved === null ? null : path.resolve(resolved))),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  // Resolve per PATH entry so a candidate that is not the CLI falls through to later entries.
  const commandCandidates = Effect.fn("AntigravityInstallation.commandCandidates")(function* (
    command: string,
    processEnvironment = environment,
  ) {
    if (command.includes("/") || command.includes("\\")) {
      const resolved = yield* commandPath(command, processEnvironment);
      return resolved === null ? [] : [resolved];
    }
    const pathValue =
      platform === "win32"
        ? Object.entries(processEnvironment).findLast(([key]) => key.toUpperCase() === "PATH")?.[1]
        : processEnvironment.PATH;
    const candidates: string[] = [];
    for (const entry of (pathValue ?? "").split(platform === "win32" ? ";" : ":")) {
      if (entry.length === 0) continue;
      const resolved = yield* commandPath(command, { ...processEnvironment, PATH: entry });
      if (resolved !== null) candidates.push(resolved);
    }
    return candidates;
  });

  const resolveUnlocked = Effect.fn("AntigravityInstallation.resolveUnlocked")(function* (
    binaryPath?: string,
    processEnvironment?: NodeJS.ProcessEnv,
  ) {
    const override = expandHomePath(binaryPath?.trim() ?? "", yield* HostProcess.HomeDirectory);
    if (override) {
      for (const candidate of yield* commandCandidates(override, processEnvironment)) {
        const selected = yield* fromExternal(candidate, "override");
        if (selected) return selected;
      }
      return yield* installationError(
        "resolve",
        "The custom Antigravity executable is missing or not executable, or it is not the agy CLI.",
      );
    }
    if (yield* fs.exists(activePath)) {
      yield* ensureRealManagedRoot("resolve");
      const active = yield* readRecord(activePath, ActiveRelease);
      const installed = yield* completedRelease(active.releaseId);
      if (yield* isWithdrawn(installed.version))
        return yield* installationError(
          "resolve",
          `Antigravity ${installed.version} no longer works with this Hobotnica release. Install a newer agy CLI locally.`,
        );
      return installed;
    }
    for (const candidate of yield* commandCandidates("agy", processEnvironment)) {
      const selected = yield* fromExternal(candidate, "path");
      if (selected) return selected;
    }
    return yield* installationError(
      "resolve",
      "Antigravity CLI (agy) was not found. Install the Antigravity CLI locally or configure a custom executable path.",
    );
  });

  const resolve: AntigravityInstallationService["resolve"] = Effect.fn(
    "AntigravityInstallation.resolve",
  )(
    function* (binaryPath?: string, processEnvironment?: NodeJS.ProcessEnv) {
      const override = expandHomePath(binaryPath?.trim() ?? "", yield* HostProcess.HomeDirectory);
      if (override) {
        const external = yield* findVerifiedExternal(
          yield* commandCandidates(override, processEnvironment),
          "override",
        );
        if (external !== null) return external;
      }
      const lookup = resolveUnlocked(binaryPath, processEnvironment);
      if (!(yield* fs.exists(managedDirectory))) return yield* lookup;
      return yield* withManagedLock("resolve", lookup).pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            if (!override && !(yield* fs.exists(activePath))) {
              const external = yield* findVerifiedExternal(
                yield* commandCandidates("agy", processEnvironment),
                "path",
              );
              if (external !== null) return external;
            }
            return yield* cause;
          }),
        ),
      );
    },
    Effect.mapError(
      wrapFailure(
        "resolve",
        "Could not read the Antigravity installation. Install the agy CLI locally or set a custom executable path.",
      ),
    ),
  );

  const acquire = (binaryPath?: string, processEnvironment?: NodeJS.ProcessEnv) =>
    Effect.acquireRelease(
      gate.withPermit(
        Effect.gen(function* () {
          const executable = yield* resolve(binaryPath, processEnvironment);
          const directory = executable.managedVersionDirectory;
          if (directory) leases.set(directory, (leases.get(directory) ?? 0) + 1);
          return executable;
        }),
      ),
      (executable) =>
        gate.withPermit(
          Effect.sync(() => {
            const directory = executable.managedVersionDirectory;
            if (!directory) return;
            const remaining = (leases.get(directory) ?? 1) - 1;
            if (remaining > 0) leases.set(directory, remaining);
            else leases.delete(directory);
          }),
        ),
    );

  const pruneInactiveReleasesBody = Effect.gen(function* () {
    if ((yield* isSymlink(managedDirectory)) || (yield* isSymlink(versionsDirectory))) return;
    const active = yield* readRecord(activePath, ActiveRelease);
    for (const entry of yield* fs.readDirectory(versionsDirectory)) {
      if (entry === active.releaseId || !/^[a-f0-9]{64}$/u.test(entry)) continue;
      const directory = path.join(versionsDirectory, entry);
      if (leases.has(directory)) continue;
      yield* removeReleaseDirectory(directory).pipe(Effect.ignore);
    }
  });

  const pruneInactiveReleases = Effect.gen(function* () {
    if (!(yield* fs.exists(activePath))) return;
    yield* withManagedLock("activate", pruneInactiveReleasesBody);
  }).pipe(
    gate.withPermitsIfAvailable(1),
    Effect.ignore,
    Effect.withSpan("AntigravityInstallation.pruneInactiveReleases"),
  );

  const start: AntigravityInstallationService["start"] = Effect.fail(
    installationError("start", OFFLINE_INSTALL_DETAIL),
  );

  const cancel = Effect.fn("AntigravityInstallation.cancel")(function* (_operationId: string) {
    return yield* installationError(
      "cancel",
      "This installation is no longer current. Refresh its status before cancelling.",
    );
  });

  const remove = Effect.fn("AntigravityInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (leases.size > 0) {
            return yield* installationError(
              "remove",
              "Stop Antigravity sessions and sign-in flows before removing its managed runtime.",
            );
          }
          if ((yield* fs.exists(managedDirectory)) || (yield* isSymlink(managedDirectory))) {
            const homeDirectory = yield* HostProcess.HomeDirectory;
            yield* withManagedLock(
              "remove",
              Effect.gen(function* () {
                const managedIsSymlink = yield* isSymlink(managedDirectory);
                if (!managedIsSymlink) {
                  const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
                  if (Option.isSome(realManaged)) {
                    for (const binaryPath of protectedBinaryPaths) {
                      const trimmed = binaryPath.trim();
                      if (!trimmed) continue;
                      const selected = yield* resolveUnlocked(trimmed).pipe(Effect.option);
                      if (Option.isSome(selected) && selected.value.managedVersionDirectory) {
                        return yield* installationError(
                          "remove",
                          "A provider instance has a custom path inside this managed runtime. Clear that path before removing it.",
                        );
                      }
                      const expanded = expandHomePath(trimmed, homeDirectory);
                      const resolved = yield* fs.realPath(expanded).pipe(Effect.option);
                      const candidate = Option.getOrElse(resolved, () => path.resolve(expanded));
                      if (candidate.startsWith(`${realManaged.value}${path.sep}`)) {
                        return yield* installationError(
                          "remove",
                          "A provider instance has a custom path inside this managed runtime. Clear that path before removing it.",
                        );
                      }
                    }
                  }
                  if (!(yield* isSymlink(versionsDirectory))) {
                    yield* unlockDirectoryTree(versionsDirectory);
                  }
                }
                yield* fs
                  .remove(managedDirectory, { recursive: true, force: true })
                  .pipe(retryWhileWindowsHoldsHandles);
              }),
            );
          }
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                operationId: null,
                phase: "idle",
                downloadedBytes: 0,
                installedVersion: null,
                canRemove: false,
                message: null,
              }) satisfies ProviderInstallState,
          );
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.mapError(
      wrapFailure(
        "remove",
        "Could not remove the managed Antigravity runtime. Check for open processes and try again.",
      ),
    ),
  );

  yield* Effect.gen(function* () {
    const canRemove = (yield* fs.exists(managedDirectory)) || (yield* isSymlink(managedDirectory));
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
    if (!(yield* fs.exists(activePath))) return;
    yield* gate.withPermit(
      withManagedLock(
        "activate",
        Effect.gen(function* () {
          if (!(yield* fs.exists(activePath))) {
            const exists =
              (yield* fs.exists(managedDirectory)) || (yield* isSymlink(managedDirectory));
            yield* SubscriptionRef.update(state, (current) => ({
              ...current,
              canRemove: exists,
            }));
            return;
          }
          yield* ensureRealManagedRoot("activate");
          const active = yield* readRecord(activePath, ActiveRelease);
          const installed = yield* completedRelease(active.releaseId);
          if (installed.managedVersionDirectory !== null) {
            yield* lockReleaseDirectory(
              installed.managedVersionDirectory,
              installed.executablePath,
              false,
            );
          }
          yield* SubscriptionRef.update(state, (current) => ({
            ...current,
            installedVersion: installed.version,
          }));
        }),
      ),
    );
  }).pipe(
    Effect.catch((cause) =>
      isLockContentionError(cause)
        ? Effect.void
        : SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                phase: "failed",
                message: isInstallationError(cause)
                  ? cause.detail
                  : "The managed Antigravity runtime is incomplete. Remove it or install the agy CLI locally.",
              }) satisfies ProviderInstallState,
          ),
    ),
  );

  yield* pruneInactiveReleases;

  return AntigravityInstallation.of({
    managedDirectory,
    resolve,
    acquire,
    compatibility,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate: Effect.void,
    remove,
  });
});
