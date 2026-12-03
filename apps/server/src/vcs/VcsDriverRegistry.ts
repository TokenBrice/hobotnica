import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { VcsError, VcsRepositoryIdentity } from "@hobotnica/contracts";
import { VcsUnsupportedOperationError } from "@hobotnica/contracts";
import { fromLenientJson } from "@hobotnica/shared/schemaJson";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsDriver from "./VcsDriver.ts";

const ExplicitVcsConfig = Schema.Struct({
  vcs: Schema.optional(
    Schema.Struct({
      kind: Schema.optional(Schema.String),
    }),
  ),
  vcsKind: Schema.optional(Schema.String),
});
const decodeExplicitVcsConfig = Schema.decodeUnknownEffect(fromLenientJson(ExplicitVcsConfig));

const DETECTION_CACHE_CAPACITY = 2_048;
// Detection costs three git processes per cwd; cached hits still stat disk, so TTL bounds only undetectable changes.
const DETECTION_CACHE_TTL = Duration.minutes(5);

export interface VcsDriverResolveInput {
  readonly cwd: string;
}

export interface VcsDriverHandle {
  readonly repository: VcsRepositoryIdentity;
  readonly driver: VcsDriver.VcsDriver["Service"];
}

/** Caches Git repository detection per cwd. */
export class VcsDriverRegistry extends Context.Service<
  VcsDriverRegistry,
  {
    /** Uncached, and fails where `detect` reads an unreadable repository as none. */
    readonly detectRepository: (
      cwd: string,
    ) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
    readonly detect: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
  }
>()("hobotnica/vcs/VcsDriverRegistry") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.makeVcsDriver;

  // Refuse colocated non-Git checkouts that explicitly select another VCS in `.hobotnica/vcs.json`.
  const assertNotExplicitUnsupportedVcs = Effect.fn(
    "VcsDriverRegistry.assertNotExplicitUnsupportedVcs",
  )(function* (cwd: string) {
    let current = path.resolve(cwd);
    while (true) {
      const candidate = path.join(current, ".hobotnica", "vcs.json");
      const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        const raw = yield* fileSystem
          .readFileString(candidate)
          .pipe(Effect.orElseSucceed(() => null));
        if (raw === null) return;
        const parsed = yield* decodeExplicitVcsConfig(raw).pipe(Effect.orElseSucceed(() => null));
        const configuredKind = parsed?.vcs?.kind ?? parsed?.vcsKind;
        if (configuredKind !== undefined && configuredKind !== "git") {
          return yield* new VcsUnsupportedOperationError({
            operation: "VcsDriverRegistry.detect",
            kind: "git",
            detail: `Unsupported VCS kind "${configuredKind}" configured in ${candidate}; Hobotnica supports only git.`,
          });
        }
        return;
      }
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
    }
  });

  const detectHandle = Effect.fn("VcsDriverRegistry.detectHandle")(function* (cwd: string) {
    yield* assertNotExplicitUnsupportedVcs(cwd);
    // Status, review and source control show a repository Git cannot read as none at all.
    // Callers that need the failure ask the driver directly.
    const repository = yield* driver.detectRepository(cwd).pipe(
      Effect.catchTags({
        VcsProcessExitError: (error) =>
          error.operation === GitVcsDriver.WORK_TREE_PROBE_OPERATION
            ? Effect.succeed(null)
            : Effect.fail(error),
      }),
    );
    return repository === null ? null : ({ repository, driver } satisfies VcsDriverHandle);
  });

  // Symlinks can put cwd outside root; then inspect cwd alone.
  const foldersBelowRoot = (cwd: string, rootPath: string) => {
    const relative = path.relative(path.resolve(rootPath), path.resolve(cwd));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return [cwd];
    }
    return Array.from({ length: relative.split(path.sep).length }, (_, levelsUp) =>
      path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
    );
  };

  const readDiskState = (cwd: string, repository: VcsRepositoryIdentity) =>
    Effect.all({
      gitEntries: Effect.forEach(foldersBelowRoot(cwd, repository.rootPath), (folder) =>
        fileSystem.exists(path.join(folder, ".git")),
      ),
      repositoryOnDisk: Effect.forEach(
        repository.metadataPath === null
          ? [cwd]
          : [cwd, path.resolve(cwd, repository.metadataPath)],
        (target) => fileSystem.exists(target),
      ).pipe(Effect.map((results) => results.every(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  const detectionCache = yield* Cache.makeWith<
    string,
    { readonly handle: VcsDriverHandle; readonly gitEntries: ReadonlyArray<boolean> } | null,
    VcsError
  >(
    (cwd) =>
      Effect.gen(function* () {
        const handle = yield* detectHandle(cwd);
        if (handle === null) return null;
        const disk = yield* readDiskState(cwd, handle.repository);
        return { handle, gitEntries: disk?.gitEntries ?? [] };
      }),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (detected) => (detected === null ? Duration.zero : DETECTION_CACHE_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const detect: VcsDriverRegistry["Service"]["detect"] = Effect.fn("VcsDriverRegistry.detect")(
    function* (input) {
      yield* assertNotExplicitUnsupportedVcs(input.cwd);
      const cached = yield* Cache.get(detectionCache, input.cwd);
      if (cached === null) return null;
      const disk = yield* readDiskState(input.cwd, cached.handle.repository);
      if (
        disk?.repositoryOnDisk &&
        disk.gitEntries.length === cached.gitEntries.length &&
        disk.gitEntries.every((exists, index) => exists === cached.gitEntries[index])
      ) {
        return cached.handle;
      }
      yield* Cache.invalidate(detectionCache, input.cwd);
      return (yield* Cache.get(detectionCache, input.cwd))?.handle ?? null;
    },
  );

  const resolve: VcsDriverRegistry["Service"]["resolve"] = Effect.fn("VcsDriverRegistry.resolve")(
    function* (input) {
      const detected = yield* detect(input);
      if (detected) {
        return detected;
      }

      return yield* new VcsUnsupportedOperationError({
        operation: "VcsDriverRegistry.resolve",
        kind: "git",
        detail: `No git repository was detected at ${input.cwd}.`,
      });
    },
  );

  return VcsDriverRegistry.of({ detectRepository: driver.detectRepository, detect, resolve });
});

export const layer = Layer.effect(VcsDriverRegistry, make);
