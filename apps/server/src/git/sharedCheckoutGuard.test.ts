import { NodePath } from "@effect/platform-node";
import { ProjectId, ThreadId } from "@hobotnica/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { busyThreadsInCheckout, findBusyCheckoutThreads } from "./sharedCheckoutGuard.ts";

const projectId = ProjectId.make("project-a");
const nestedProjectId = ProjectId.make("project-nested");
const childRepositoryProjectId = ProjectId.make("project-child-repo");
const otherProjectId = ProjectId.make("project-b");

const thread = (
  title: string,
  overrides: {
    readonly projectId?: ProjectId;
    readonly worktreePath?: string | null;
    readonly archived?: boolean;
    readonly activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
  } = {},
) => ({
  id: ThreadId.make(title),
  title,
  projectId: overrides.projectId ?? projectId,
  worktreePath: overrides.worktreePath ?? null,
  archived: overrides.archived ?? false,
  activityRunStatus:
    overrides.activityRunStatus === undefined ? "running" : overrides.activityRunStatus,
});

describe("busyThreadsInCheckout", () => {
  it("finds running local threads in the project root checkout", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/repo"],
      projectIds: new Set([projectId]),
      threads: [
        thread("local running"),
        thread("local idle", { activityRunStatus: null }),
        thread("worktree running", { worktreePath: "/worktrees/a" }),
        thread("other project", { projectId: otherProjectId }),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["local running"]);
  });

  it("finds running threads that share a worktree", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/worktrees/a"],
      projectIds: new Set(),
      threads: [
        thread("same worktree", { worktreePath: "/worktrees/a", activityRunStatus: "waiting" }),
        thread("other worktree", { worktreePath: "/worktrees/b" }),
        thread("local running"),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["same worktree"]);
  });

  it("matches Windows worktrees with different drive casing and separators", () => {
    const busy = thread("busy worktree", { worktreePath: "C:\\repo\\wt" });
    expect(
      busyThreadsInCheckout({
        checkoutPaths: ["c:/repo/wt"],
        projectIds: new Set(),
        threads: [busy],
      }),
    ).toEqual([busy]);
  });
});

describe("findBusyCheckoutThreads", () => {
  const repositoryRootFor = (repositoryRoot: string) => (cwd: string) =>
    Effect.succeed(cwd.endsWith("/child") ? `${repositoryRoot}/child` : repositoryRoot);

  const guardLayer = (input: {
    readonly repositoryRoot: string;
    readonly threads: ReadonlyArray<ReturnType<typeof thread>>;
    readonly failWorktreeLookup?: boolean;
    readonly windows?: boolean;
  }) =>
    Layer.mergeAll(
      input.windows ? NodePath.layerWin32 : NodePath.layerPosix,
      Layer.mock(ProjectService.ProjectService)({
        snapshot: Effect.succeed({
          projects: [
            { id: projectId, workspaceRoot: input.repositoryRoot },
            {
              id: nestedProjectId,
              workspaceRoot: input.windows ? "c:/repo/packages\\app" : "/repo/packages/app",
            },
            { id: childRepositoryProjectId, workspaceRoot: `${input.repositoryRoot}/child` },
            { id: otherProjectId, workspaceRoot: "/other" },
          ],
        } as never),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getShellSnapshot: (options) =>
          options?.worktreePath !== undefined && input.failWorktreeLookup
            ? Effect.fail("worktree lookup failed" as never)
            : Effect.succeed(
                (() => {
                  const matching = input.threads.filter(
                    (candidate) =>
                      (options?.projectId === undefined ||
                        candidate.projectId === options.projectId) &&
                      (options?.worktreePath === undefined ||
                        candidate.worktreePath === options.worktreePath),
                  );
                  return {
                    threads: matching.filter((candidate) => !candidate.archived),
                    archivedThreads: matching.filter((candidate) => candidate.archived),
                  } as never;
                })(),
              ),
      }),
    );

  it.effect("finds busy threads from a subdirectory of a busy checkout", () =>
    Effect.gen(function* () {
      const busy = yield* findBusyCheckoutThreads("/repo/src", repositoryRootFor("/repo")).pipe(
        Effect.provide(guardLayer({ repositoryRoot: "/repo", threads: [thread("local running")] })),
      );
      expect(busy.map(({ title }) => title)).toEqual(["local running"]);
    }),
  );

  it.effect("keeps a busy thread when another lookup fails", () =>
    Effect.gen(function* () {
      const busy = yield* findBusyCheckoutThreads("/repo", repositoryRootFor("/repo")).pipe(
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [thread("local running")],
            failWorktreeLookup: true,
          }),
        ),
      );
      expect(busy.map(({ title }) => title)).toEqual(["local running"]);
    }),
  );

  it.effect("finds busy threads in a nested project or archived thread", () =>
    Effect.gen(function* () {
      const busy = yield* findBusyCheckoutThreads("/repo", repositoryRootFor("/repo")).pipe(
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              thread("nested running", { projectId: nestedProjectId }),
              thread("archived running", { archived: true }),
              thread("other running", { projectId: otherProjectId }),
              thread("child repository running", { projectId: childRepositoryProjectId }),
            ],
          }),
        ),
      );
      expect(busy.map(({ title }) => title).toSorted()).toEqual([
        "archived running",
        "nested running",
      ]);
    }),
  );

  it.effect(
    "finds Windows subdirectories with mixed separators and excludes nested repositories",
    () =>
      Effect.gen(function* () {
        const repositoryRoot = "C:\\repo";
        const busy = yield* findBusyCheckoutThreads(
          repositoryRoot,
          repositoryRootFor(repositoryRoot),
        ).pipe(
          Effect.provide(
            guardLayer({
              repositoryRoot,
              windows: true,
              threads: [
                thread("nested running", { projectId: nestedProjectId }),
                thread("child repository running", { projectId: childRepositoryProjectId }),
              ],
            }),
          ),
        );
        expect(busy.map(({ title }) => title)).toEqual(["nested running"]);
      }),
  );

  it.effect("returns empty when no thread is working", () =>
    Effect.gen(function* () {
      const busy = yield* findBusyCheckoutThreads("/repo", repositoryRootFor("/repo")).pipe(
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [thread("local idle", { activityRunStatus: null })],
          }),
        ),
      );
      expect(busy).toEqual([]);
    }),
  );
});
