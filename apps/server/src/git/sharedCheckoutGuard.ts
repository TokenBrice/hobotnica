import { type OrchestrationV2ThreadShell, type ProjectId } from "@hobotnica/contracts";
import { normalizeProjectPathForComparison } from "@hobotnica/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { truncateUtf8Head } from "../orchestration-v2/storageCaps.ts";
import * as ProjectService from "../project/ProjectService.ts";

type CheckoutThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "title" | "projectId" | "worktreePath" | "activityRunStatus"
>;

/** Threads with an active run whose working directory is one of `checkoutPaths`. */
export function busyThreadsInCheckout<T extends CheckoutThread>(input: {
  readonly checkoutPaths: ReadonlyArray<string>;
  readonly projectIds: ReadonlySet<ProjectId>;
  readonly threads: ReadonlyArray<T>;
}): ReadonlyArray<T> {
  const checkoutPaths = new Set(input.checkoutPaths.map(normalizeProjectPathForComparison));
  return input.threads.filter(
    (thread) =>
      (thread.activityRunStatus ?? null) !== null &&
      (thread.worktreePath === null
        ? input.projectIds.has(thread.projectId)
        : checkoutPaths.has(normalizeProjectPathForComparison(thread.worktreePath))),
  );
}

export const findBusyCheckoutThreads = Effect.fn("sharedCheckoutGuard.findBusyCheckoutThreads")(
  function* <E>(cwd: string, repositoryRoot: (cwd: string) => Effect.Effect<string | null, E>) {
    const path = yield* Path.Path;
    const projectService = yield* ProjectService.ProjectService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
    const root = yield* repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
    const checkoutPaths = [...new Set([cwd, ...(root === null ? [] : [root])])];
    const isCheckoutPath = (candidate: string) =>
      checkoutPaths.some((checkout) => path.relative(checkout, candidate) === "");
    const projects = yield* projectService.snapshot.pipe(
      Effect.map((snapshot) => snapshot.projects),
      Effect.orElseSucceed(() => []),
    );
    // A project rooted inside the checkout shares it, as in a monorepo package, unless it is its
    // own repository nested there.
    const nested = yield* Effect.forEach(
      projects.filter(({ workspaceRoot }) => {
        if (root === null || isCheckoutPath(workspaceRoot)) return false;
        const relative = path.relative(root, workspaceRoot);
        return (
          !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)
        );
      }),
      (project) =>
        repositoryRoot(project.workspaceRoot).pipe(
          Effect.map((projectRoot) =>
            root !== null && projectRoot !== null && path.relative(root, projectRoot) === ""
              ? [project]
              : [],
          ),
          Effect.orElseSucceed(() => []),
        ),
      { concurrency: "unbounded" },
    );
    const projectIds = new Set(
      [
        ...projects.filter(({ workspaceRoot }) => isCheckoutPath(workspaceRoot)),
        ...nested.flat(),
      ].map(({ id }) => id),
    );
    // Archiving does not stop a run, so archived threads can still be working. Each lookup fails
    // open on its own, so one failure keeps what the others found.
    const snapshots = yield* Effect.forEach(
      [
        ...checkoutPaths.map((worktreePath) => threadManagement.getShellSnapshot({ worktreePath })),
        ...[...projectIds].map((projectId) => threadManagement.getShellSnapshot({ projectId })),
      ],
      (snapshot) =>
        snapshot.pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] }))),
      { concurrency: "unbounded" },
    );
    const busy = busyThreadsInCheckout({
      checkoutPaths,
      projectIds,
      threads: snapshots.flatMap((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads]),
    });
    return [...new Map(busy.map((thread) => [thread.id, thread])).values()];
  },
);

const MAX_NAMED_CHECKOUT_OCCUPANTS = 3;
// Same cut as task_status wave member labels, so a name here matches the member there.
const CHECKOUT_WARNING_NAME_BYTES = 96;
const CHECKOUT_WARNING_TAIL = 'Use isolation: "worktree" to avoid concurrent edits.';

// A title is free text and may hold a line break; each run of them becomes one space, so the
// warning stays one line before the byte cut.
const warningName = (text: string) =>
  truncateUtf8Head(
    text.replace(/[\v\f\n\r\u0085\u2028\u2029]+/gu, " "),
    CHECKOUT_WARNING_NAME_BYTES,
    "…",
  ).replaceAll('"', "'");

const namedFew = (names: ReadonlyArray<string>): string => {
  const shown = names.slice(0, MAX_NAMED_CHECKOUT_OCCUPANTS);
  const rest = names.length - shown.length;
  return rest === 0 ? shown.join(", ") : `${shown.join(", ")} and ${rest} more`;
};

const quotedName = (text: string) => `"${warningName(text)}"`;

/** `seatIndex 0 "label"` per seat, at most three, then `and N more`. Wave warnings, refusals and cleanup reasons all name a seat this way. */
export const formatSeatList = (
  seats: ReadonlyArray<{ readonly seatIndex: number; readonly label?: string | undefined }>,
): string =>
  namedFew(
    seats.map(({ seatIndex, label }) =>
      label === undefined
        ? `seatIndex ${seatIndex}`
        : `seatIndex ${seatIndex} ${quotedName(label)}`,
    ),
  );

export const waveSeatsWarning = (
  seats: ReadonlyArray<{ readonly seatIndex: number; readonly label?: string | undefined }>,
): string =>
  `${seats.length} wave seats can share this checkout concurrently (${formatSeatList(seats)}). ${CHECKOUT_WARNING_TAIL}`;

export const busyCheckoutThreadsWarning = (
  threads: ReadonlyArray<{ id: string; title: string }>,
): string =>
  `${threads.length} thread${threads.length === 1 ? " is" : "s are"} active in this checkout (${namedFew(
    threads.map(({ id, title }) => `${quotedName(title)} (${id})`),
  )}). ${CHECKOUT_WARNING_TAIL}`;
