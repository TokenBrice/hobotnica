import { ServerSettingsError } from "@hobotnica/contracts";
import { resolveSymlinkTarget } from "@hobotnica/shared/symlink";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { watchDirectoryReplacements } from "../watchDirectoryReplacements.ts";

export interface SettingsWatcherOptions {
  readonly settingsPath: string;
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly watcherScope: Scope.Scope;
  readonly onWatchRetry: () => void;
  readonly onChange: Effect.Effect<void, ServerSettingsError>;
}

export const startSettingsWatcher = (options: SettingsWatcherOptions) => {
  const { settingsPath, fs, pathService, watcherScope, onWatchRetry, onChange } = options;

  // `ready` completes once the watch is registered, or once it fails to be.
  const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
    const directory = pathService.dirname(filePath);
    const fileName = pathService.basename(filePath);
    const resolvedFilePath = pathService.resolve(filePath);
    return Stream.unwrap(
      Effect.gen(function* () {
        const retry = yield* Deferred.isDone(ready);
        const registered = yield* Deferred.make<void>();
        const events = fs
          .watch(directory, {
            onReady: () => {
              if (retry) onWatchRetry();
              Deferred.doneUnsafe(ready, Exit.void);
              Deferred.doneUnsafe(registered, Exit.void);
            },
          })
          .pipe(
            Stream.filter(
              (event) =>
                event.path === fileName ||
                event.path === filePath ||
                pathService.resolve(directory, event.path) === resolvedFilePath,
            ),
            Stream.as(undefined),
            Stream.ensuring(Deferred.succeed(ready, undefined)),
          );
        // A watch gap may hide both edits and symlink repoints. Recheck once armed again.
        return retry
          ? Stream.merge(events, Stream.fromEffect(Deferred.await(registered)), {
              haltStrategy: "left",
            })
          : events;
      }),
    ).pipe(
      Stream.ignoreCause({ log: true }),
      Stream.repeat(
        Schedule.exponential("1 second").pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Duration.min(duration, Duration.seconds(60))),
          ),
        ),
      ),
    );
  };

  // A directory watch follows the directory's inode, so when the target's
  // directory is renamed away and another takes its path, watch the new one.
  const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
    watchDirectoryReplacements(
      (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
      Stream.unwrap(
        Effect.gen(function* () {
          const registered = yield* Deferred.make<void>();
          return Stream.merge(
            watchFileChanges(linkTargetPath, registered),
            // Startup reloads once ready. Later watches trigger their own reload.
            Stream.fromEffect(
              Deferred.await(registered).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ).pipe(
              Stream.filter((completedStartup) => !completedStartup),
              Stream.as(undefined),
            ),
          );
        }),
      ),
    );

  return Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = onChange.pipe(Effect.ignoreCause({ log: true }));

    // Watch symlink targets' directories for rewrites; re-resolve link changes to follow repointing.
    const watchLinkTarget = Effect.gen(function* () {
      const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
      if (linkTargetPath === pathService.resolve(settingsPath)) {
        return Option.none<string>();
      }
      yield* fs
        .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
        .pipe(Effect.ignore({ log: true }));
      return Option.some(linkTargetPath);
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    const settingsReady = yield* Deferred.make<void>();
    const linkTargetReady = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const [settingsEvents, resolveEvents] = yield* watchFileChanges(
        settingsPath,
        settingsReady,
      ).pipe(Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }));
      // Buffer settings path changes while resolving the first target.
      const linkTargetEvents = Stream.fromEffect(
        Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
      ).pipe(
        Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () =>
              Stream.fromEffect(Deferred.succeed(linkTargetReady, undefined)).pipe(Stream.drain),
            onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, linkTargetReady),
          }),
        ),
      );

      // Saves emit multiple events; fs.watch may fire before content is flushed.
      yield* Stream.merge(settingsEvents, linkTargetEvents).pipe(
        Stream.debounce(Duration.millis(100)),
        Stream.runForEach(() => revalidateAndEmitSafely),
      );
    }).pipe(
      Effect.scoped,
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(linkTargetReady, undefined)),
      Effect.forkIn(watcherScope),
    );
    // Edits made once `start` returns must reach a registered watch.
    yield* Deferred.await(linkTargetReady);
  });
};
