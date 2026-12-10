import { NodePath } from "@effect/platform-node";
import { ProjectId, ThreadId } from "@hobotnica/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { utf8ByteLength } from "../orchestration-v2/storageCaps.ts";
import {
  busyCheckoutThreadsWarning,
  busyThreadsInCheckout,
  findBusyCheckoutThreads,
  formatSeatList,
  waveSeatsWarning,
} from "./sharedCheckoutGuard.ts";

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

describe("checkout warnings", () => {
  const tail = 'Use isolation: "worktree" to avoid concurrent edits.';
  const labelOf = (entry: string) => entry.slice('seatIndex 0 "'.length, -1);

  it("formatSeatList writes 0-based seats, three at most, then the rest as a count", () => {
    expect(formatSeatList([{ seatIndex: 0 }, { seatIndex: 1 }])).toBe("seatIndex 0, seatIndex 1");
    expect(
      formatSeatList([
        { seatIndex: 0, label: "Review auth" },
        { seatIndex: 1, label: "Review api" },
      ]),
    ).toBe('seatIndex 0 "Review auth", seatIndex 1 "Review api"');
    expect(formatSeatList([{ seatIndex: 0 }, { seatIndex: 2 }, { seatIndex: 3 }])).toBe(
      "seatIndex 0, seatIndex 2, seatIndex 3",
    );
    expect(
      formatSeatList([{ seatIndex: 0 }, { seatIndex: 1 }, { seatIndex: 2 }, { seatIndex: 3 }]),
    ).toBe("seatIndex 0, seatIndex 1, seatIndex 2 and 1 more");
    expect(formatSeatList([])).toBe("");
  });

  it("formatSeatList names one seat, the refusal input, with or without a title", () => {
    expect(formatSeatList([{ seatIndex: 1, label: "Unavailable" }])).toBe(
      'seatIndex 1 "Unavailable"',
    );
    expect(formatSeatList([{ seatIndex: 1, label: undefined }])).toBe("seatIndex 1");
  });

  it("formatSeatList cuts a label to 96 bytes and keeps it one quoted token", () => {
    const long = formatSeatList([{ seatIndex: 0, label: "a".repeat(200) }]);
    expect(long).toBe(`seatIndex 0 "${"a".repeat(93)}…"`);
    expect(utf8ByteLength(labelOf(long))).toBe(96);
    const cjk = formatSeatList([{ seatIndex: 0, label: "漢".repeat(50) }]);
    expect(cjk).toBe(`seatIndex 0 "${"漢".repeat(31)}…"`);
    expect(utf8ByteLength(labelOf(cjk))).toBe(96);
    expect(formatSeatList([{ seatIndex: 0, label: 'Say "hi"' }])).toBe(`seatIndex 0 "Say 'hi'"`);
  });

  it("waveSeatsWarning counts every seat and bounds the line", () => {
    const two = waveSeatsWarning([{ seatIndex: 0 }, { seatIndex: 1 }]);
    expect(two).toBe(
      `2 wave seats can share this checkout concurrently (seatIndex 0, seatIndex 1). ${tail}`,
    );
    expect(utf8ByteLength(two)).toBe(130);
    const wide = waveSeatsWarning(Array.from({ length: 100 }, (_, seatIndex) => ({ seatIndex })));
    expect(wide).toBe(
      `100 wave seats can share this checkout concurrently (seatIndex 0, seatIndex 1, seatIndex 2 and 97 more). ${tail}`,
    );
    expect(utf8ByteLength(wide)).toBe(157);
    const labelled = ["a", "b", "c"].map((fill, seatIndex) => ({
      seatIndex,
      label: fill.repeat(96),
    }));
    expect(utf8ByteLength(waveSeatsWarning(labelled))).toBe(440);
    const late = Array.from({ length: 13 }, (_, offset) => ({
      seatIndex: 10 + offset,
      label: `${offset}`.repeat(96),
    }));
    expect(utf8ByteLength(waveSeatsWarning(late))).toBe(456);
  });

  it("busyCheckoutThreadsWarning joins busy threads into one bounded line", () => {
    const one = busyCheckoutThreadsWarning([{ id: "thread-1", title: "Fix login" }]);
    expect(one).toBe(`1 thread is active in this checkout ("Fix login" (thread-1)). ${tail}`);
    expect(utf8ByteLength(one)).toBe(114);
    const five = busyCheckoutThreadsWarning(
      ["A", "B", "C", "D", "E"].map((title, index) => ({ id: `t${index + 1}`, title })),
    );
    expect(five).toBe(
      `5 threads are active in this checkout ("A" (t1), "B" (t2), "C" (t3) and 2 more). ${tail}`,
    );
    expect(utf8ByteLength(five)).toBe(133);
    const long = busyCheckoutThreadsWarning([{ id: "t1", title: 'Say "hi" ' + "x".repeat(200) }]);
    expect(long).toBe(
      `1 thread is active in this checkout ("Say 'hi' ${"x".repeat(84)}…" (t1)). ${tail}`,
    );
  });

  it("folds the line breaks of a seat label or a thread title into one space", () => {
    const breaks = /[\v\f\n\r\u0085\u2028\u2029]/u;
    const seats = [
      { seatIndex: 0, label: "Fix\nlogin" },
      { seatIndex: 1, label: "Refactor\r\n\u2028api\u2029now" },
    ];
    expect(formatSeatList(seats)).toBe('seatIndex 0 "Fix login", seatIndex 1 "Refactor api now"');
    expect(formatSeatList(seats)).not.toMatch(breaks);
    const wave = waveSeatsWarning(seats);
    expect(wave).toBe(
      `2 wave seats can share this checkout concurrently (seatIndex 0 "Fix login", seatIndex 1 "Refactor api now"). ${tail}`,
    );
    expect(wave).not.toMatch(breaks);
    const threads = busyCheckoutThreadsWarning([{ id: "thread-1", title: "Fix\nlogin" }]);
    expect(threads).toBe(`1 thread is active in this checkout ("Fix login" (thread-1)). ${tail}`);
    expect(threads).not.toMatch(breaks);
  });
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
