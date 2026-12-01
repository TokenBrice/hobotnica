import type { TaskFolder } from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

const useLease = <A, E, R>(
  cwd: string,
  use: (semaphore: Semaphore.Semaphore) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    leases.set(cwd, lease);
    lease.users++;
    return use(lease.semaphore).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lease.users--;
          if (lease.users === 0) leases.delete(cwd);
        }),
      ),
    );
  });

export const withWorkspaceLease = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
  useLease(cwd, (lease) => lease.withPermit(effect));

export const tryWorkspaceLease = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
  useLease(cwd, (lease) => lease.withPermitsIfAvailable(1)(effect)).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new WorkspaceCheckpointFenceError()),
        onSome: Effect.succeed,
      }),
    ),
  );

export const tryWorkspaceLeases = <A, E, R>(
  directories: ReadonlyArray<string>,
  effect: Effect.Effect<A, E, R>,
) =>
  [...new Set(directories)]
    .sort()
    .reduceRight<Effect.Effect<A, E | WorkspaceCheckpointFenceError, R>>(
      (inner, directory) => tryWorkspaceLease(directory, inner),
      effect,
    );

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly roots: ReadonlyArray<string>;
  readonly kind: "restore" | "cleanup" | "layout" | "verification" | "turn-start";
  readonly nonblocking: boolean;
}

const reservations = new Set<Reservation>();
const checkpointFences = new Map<string, ReadonlyArray<string>>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

export const workspaceRootsOverlap = (
  path: Path.Path,
  first: ReadonlyArray<string>,
  second: ReadonlyArray<string>,
) => first.some((a) => second.some((b) => contains(path, a, b) || contains(path, b, a)));

export const taskFolderWorkspaceRoots = (folder: TaskFolder) => [
  folder.root,
  folder.projectPath,
  ...folder.repositories.map(({ worktreePath }) => worktreePath),
];

const notifyReservationReleased = () => {
  const released = reservationReleased;
  reservationReleased = Deferred.makeUnsafe<void>();
  Deferred.doneUnsafe(released, Effect.void);
};

export const setCheckpointFence = (id: string, roots: ReadonlyArray<string> | null) =>
  Effect.sync(() => {
    if (roots === null) checkpointFences.delete(id);
    else checkpointFences.set(id, roots);
    notifyReservationReleased();
  });

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  (a.kind !== "turn-start" || b.kind !== "turn-start") &&
  workspaceRootsOverlap(path, a.roots, b.roots);

export class WorkspaceCheckpointFenceError extends Schema.TaggedError<WorkspaceCheckpointFenceError>()(
  "WorkspaceCheckpointFenceError",
  {},
) {
  override get message() {
    return "A checkpoint operation fences this workspace.";
  }
}

const reserve = (path: Path.Path, reservation: Reservation): Effect.Effect<boolean> =>
  Effect.suspend(() => {
    const fenced =
      reservation.kind !== "restore" &&
      [...checkpointFences.values()].some((roots) =>
        workspaceRootsOverlap(path, reservation.roots, roots),
      );
    if (fenced && reservation.kind === "cleanup") return Effect.succeed(false);
    if (fenced || [...reservations].some((held) => conflicts(path, held, reservation))) {
      if (reservation.nonblocking) return Effect.succeed(false);
      return Deferred.await(reservationReleased).pipe(Effect.andThen(reserve(path, reservation)));
    }
    reservations.add(reservation);
    return Effect.succeed(true);
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (reservations.delete(reservation)) notifyReservationReleased();
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
export const canonicalWorkspacePath = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalWorkspacePath(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  <F>(kind: Reservation["kind"], refused: Effect.Effect<never, F>, nonblocking = false) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string | ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | F, R> =>
    Effect.forEach(typeof cwd === "string" ? [cwd] : cwd, (root) =>
      canonicalWorkspacePath(fileSystem, path, root),
    ).pipe(
      Effect.flatMap((roots) => {
        const reservation: Reservation = { roots, kind, nonblocking };
        return reserve(path, reservation).pipe(
          Effect.flatMap((reserved): Effect.Effect<A, E | F, R> => (reserved ? effect : refused)),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore", Effect.never);

export const withWorkspaceCleanupReservation = withReservation(
  "cleanup",
  Effect.fail(new WorkspaceCheckpointFenceError()),
);

export const tryWorkspaceCleanupReservation = withReservation(
  "cleanup",
  Effect.fail(new WorkspaceCheckpointFenceError()),
  true,
);

export const withWorkspaceLayoutReservation = withReservation(
  "layout",
  Effect.fail(new WorkspaceCheckpointFenceError()),
);

const withFreshReservation =
  <F>(reserve: ReturnType<typeof withReservation<F>>) =>
  <S extends { readonly roots: ReadonlyArray<string> }, A, E, R, E2, R2>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    read: Effect.Effect<S, E2, R2>,
    use: (snapshot: S) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | E2 | F, R | R2> => {
    const attempt: Effect.Effect<A, E | E2 | F, R | R2> = Effect.gen(function* () {
      const before = yield* read;
      const result = yield* reserve(
        fileSystem,
        path,
        before.roots,
        Effect.gen(function* () {
          const live = yield* read;
          if (
            before.roots.length !== live.roots.length ||
            before.roots.some((root, index) => root !== live.roots[index])
          )
            return Option.none<A>();
          return Option.some(yield* use(live));
        }),
      );
      if (Option.isSome(result)) return result.value;
      return yield* attempt;
    });
    return attempt;
  };

export const withTurnStartReservation = withReservation("turn-start", Effect.never);

export const withVerificationReservation = withReservation("verification", Effect.never);

export const withFreshTurnStartReservation = withFreshReservation<never>(withTurnStartReservation);
export const withFreshVerificationReservation = withFreshReservation<never>(
  withVerificationReservation,
);
export const withFreshCheckpointReservation = withFreshReservation<never>(
  withCheckpointRestoreReservation,
);
export const withFreshLayoutReservation = withFreshReservation<WorkspaceCheckpointFenceError>(
  withWorkspaceLayoutReservation,
);
export const withFreshCleanupReservation = withFreshReservation<WorkspaceCheckpointFenceError>(
  withWorkspaceCleanupReservation,
);
