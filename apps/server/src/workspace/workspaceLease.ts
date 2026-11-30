import type { TaskFolder } from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    leases.set(cwd, lease);
    lease.users++;
    return lease.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lease.users--;
          if (lease.users === 0) leases.delete(cwd);
        }),
      ),
    );
  });

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly roots: ReadonlyArray<string>;
  readonly kind: "restore" | "cleanup" | "verification" | "turn-start";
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
  <F>(kind: Reservation["kind"], refused: Effect.Effect<never, F>) =>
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
        const reservation: Reservation = { roots, kind };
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

export const withTurnStartReservation = withReservation("turn-start", Effect.never);

export const withVerificationReservation = withReservation("verification", Effect.never);
