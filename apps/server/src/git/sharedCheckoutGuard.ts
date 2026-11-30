import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@hobotnica/contracts";
import { normalizeProjectPathForComparison } from "@hobotnica/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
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

function describeBusyCheckout(titles: ReadonlyArray<string>): string {
  const quoted = titles.map((title) => `'${title}'`);
  const names =
    quoted.length <= 2
      ? quoted.join(" and ")
      : `${quoted.slice(0, 2).join(", ")} and ${quoted.length - 2} more`;
  return `${names} ${quoted.length === 1 ? "is" : "are"} still working in this checkout. Wait for ${quoted.length === 1 ? "it" : "them"} to finish, or use a worktree for a separate branch.`;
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

/** Switching a shared checkout's ref moves every thread working in it, mid-turn included. */
export const assertCheckoutIdle = Effect.fn("sharedCheckoutGuard.assertCheckoutIdle")(function* (
  operation: string,
  cwd: string,
) {
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const busy = yield* findBusyCheckoutThreads(cwd, gitWorkflow.repositoryRoot);
  const titles = busy.map((thread) => thread.title);
  if (titles.length === 0) return;
  return yield* new GitCommandError({
    operation,
    command: "git checkout",
    cwd,
    detail: describeBusyCheckout(titles),
  });
});
