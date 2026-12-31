import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as GitManager from "./git/GitManager.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as SqliteTestkit from "./persistence/Sqlite.testkit.ts";
import * as WorktreeSetupRunner from "./project/WorktreeSetupRunner.ts";
import {
  at,
  cleanupFixture,
  cleanupTestLayer,
  DAY_MS,
  NOW_MS,
  pausedMeasurementFixture,
  runCleanupTest,
  shell,
} from "./storageCleanup.testkit.ts";

describe("subagent worktree ownership", () => {
  it.effect.each([
    "child",
    "grandchild",
    "immediate",
    "active-parent",
    "recent-settle",
    "settle-grace",
    "recent-child-activity",
    "running-child",
    "pending-child",
    "running-parent",
    "pending-parent",
    "unsettled-child",
    "legacy-pinned-child",
    "fork",
    "missing-parent",
    "cycle",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
        settledAt:
          scenario === "active-parent"
            ? null
            : scenario === "recent-settle" || scenario === "settle-grace"
              ? at(-30_000)
              : scenario === "immediate"
                ? at(-120_000)
                : at(-20 * DAY_MS),
        settledOverride: scenario === "active-parent" ? null : "settled",
        updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : ["grandchild", "running-parent", "pending-parent"].includes(scenario)
                  ? ThreadId.make("middle")
                  : root.id,
          rootThreadId: root.id,
          relationshipToParent: scenario === "fork" ? "fork" : "subagent",
        },
        status: scenario === "running-child" ? "running" : "completed",
        pendingBackgroundTasks:
          scenario === "pending-child" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt: scenario === "recent-child-activity" ? at(-2 * DAY_MS) : null,
        settledOverride: scenario === "unsettled-child" ? "active" : null,
      });
      // A pin stored before pinning was removed no longer holds a child's checkout.
      const stored =
        scenario === "legacy-pinned-child" ? { ...child, pinnedAt: at(-DAY_MS) } : child;
      const middle = shell({
        id: ThreadId.make("middle"),
        status: scenario === "running-parent" ? "running" : "idle",
        pendingBackgroundTasks:
          scenario === "pending-parent" ? [{ taskId: "task", kind: "command" }] : [],
        lineage: {
          parentThreadId: root.id,
          rootThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([stored, middle, root]);
      const report = yield* fixture.service.sweepNow;
      const removed = ["child", "grandchild", "immediate", "legacy-pinned-child"].includes(
        scenario,
      );
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "settle-grace"
            ? "Settled moments ago"
            : scenario === "recent-settle"
              ? "Settled for 0 of 8 days"
              : scenario === "recent-child-activity"
                ? "Settled for 2 of 8 days"
                : scenario === "running-child" || scenario === "pending-child"
                  ? "Thread is running or has pending work"
                  : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["merge", "squash"] as const)(
    "removes an isolated subagent worktree whose branch reached the default branch through its parent's merged pull request (%s)",
    (strategy) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent work\n");
        yield* command(worktree, ["commit", "-am", "subagent work"]);
        // The parent merges the subagent's branch into its own and ships one pull request.
        yield* command(repo, ["branch", "parent-branch", "main"]);
        yield* command(repo, ["checkout", "parent-branch"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge subagent", "feature"]);
        yield* command(repo, ["checkout", "main"]);
        if (strategy === "merge") {
          yield* command(repo, [
            "merge",
            "--no-ff",
            "-m",
            "merge parent pull request",
            "parent-branch",
          ]);
        } else {
          yield* command(repo, ["merge", "--squash", "parent-branch"]);
          yield* command(repo, ["commit", "-m", "squash parent pull request"]);
        }
        yield* command(repo, ["push", "origin", "main"]);
        const parentHead = (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim();
        fixture.setBranchPullRequests({
          "parent-branch": {
            number: 7,
            title: "Parent work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "parent-branch",
            headSha: parentHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          settledAt: at(-DAY_MS),
          createdAt: at(-3 * DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);

        const report = yield* fixture.service.sweepNow;
        expect(report.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("looks up a parent branch's pull request once for all its subagents", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
      });
      const { repo, command, fs, config } = fixture;
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      const parent = shell({
        branch: "parent-branch",
        status: "completed",
        settledAt: at(-DAY_MS),
        updatedAt: at(-DAY_MS),
      });
      const children = [1, 2, 3].map((index) =>
        shell({
          id: ThreadId.make(`child-${index}`),
          branch: `child-${index}`,
          worktreePath: `${config.worktreesDir}/child-${index}`,
          status: "completed",
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        }),
      );
      for (const { branch, worktreePath } of children) {
        yield* command(repo, ["worktree", "add", "-b", branch!, worktreePath!]);
        yield* command(worktreePath!, ["commit", "--allow-empty", "-m", "unshipped"]);
      }
      fixture.setThreads([parent, ...children]);

      const report = yield* fixture.service.sweepNow;
      expect(report.counts).toEqual({ removed: 0, kept: 3, failed: 0 });
      expect(fixture.branchPullRequestLookups().toSorted()).toEqual([
        "child-1",
        "child-2",
        "child-3",
        "parent-branch",
      ]);
      // The next sweep asks again, since the pull request may have merged since.
      yield* fixture.service.sweepNow;
      expect(
        fixture.branchPullRequestLookups().filter((branch) => branch === "parent-branch"),
      ).toHaveLength(2);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "parent-unsettled",
    "parent-resettled",
    "child-unsettled",
    "intermediate-running",
    "intermediate-pending",
  ] as const)("cancels inherited settlement during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        const root = shell({ settledAt: at(-20 * DAY_MS), settledOverride: "settled" });
        const middle = shell({
          id: ThreadId.make("middle"),
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: middle.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          { ...child, settledOverride: change === "child-unsettled" ? "active" : null },
          {
            ...middle,
            status: change === "intermediate-running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "intermediate-pending" ? [{ taskId: "task", kind: "command" }] : [],
          },
          change === "child-unsettled" || change.startsWith("intermediate-")
            ? root
            : {
                ...root,
                settledAt: change === "parent-resettled" ? at(0) : null,
                settledOverride: change === "parent-resettled" ? "settled" : "active",
                updatedAt: at(0),
              },
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Parent settlement changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "idle",
    "grandchild",
    "branchless",
    "branchless-running",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "running",
    "pending",
    "unrelated",
    "fork",
    "side-chat",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: ["branchless", "branchless-running"].includes(scenario) ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" || scenario === "side-chat"
              ? "fork"
              : scenario === "unrelated"
                ? null
                : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
        },
        status: ["running", "branchless-running"].includes(scenario) ? "running" : "completed",
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.sweepNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner", "side-chat"].includes(
        scenario,
      );
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : ["running", "pending", "branchless-running"].includes(scenario)
            ? "Thread is running or has pending work"
            : shared
              ? "Shared by 2 threads"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "A subagent thread's branch differs from this worktree's branch"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : scenario === "branchless"
                        ? "Thread has no branch"
                        : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a checkout two top-level threads store through a symlinked parent", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      });
      const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
      yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({ ...settled, id: ThreadId.make("other"), worktreePath: `${linkedParent}/feature` }),
      ]);
      const report = yield* fixture.service.sweepNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ outcome: "kept", reason: "Shared by 2 threads" }),
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a checkout two top-level threads store in different case on Windows", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
      }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      const settled = { branch: "feature", settledAt: at(-20 * DAY_MS) };
      fixture.setThreads([
        shell({ ...settled, worktreePath: fixture.worktree }),
        shell({
          ...settled,
          id: ThreadId.make("other"),
          worktreePath: fixture.worktree.toUpperCase(),
        }),
      ]);
      const report = yield* fixture.service.sweepNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ outcome: "kept", reason: "Shared by 2 threads" }),
      ]);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "running",
    "pending",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("settled worktree rechecks", () => {
  it.effect("keeps the worktree past grace until queued settlement cleanup succeeds", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture(undefined, yield* SqlClient.SqlClient);
        const thread = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          settledAt: at(0),
          updatedAt: at(0),
        });
        fixture.setThreads([thread]);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const effectId = "settle-cleanup";
        const workerId = "settlement-worker";
        yield* outbox.enqueue([
          {
            id: effectId,
            threadId: thread.id,
            commandId: CommandId.make("settle"),
            request: { type: "thread.settle-cleanup", settledAtMs: NOW_MS },
          },
        ]);
        yield* TestClock.adjust("61 seconds");
        const expectKept = Effect.gen(function* () {
          const report = yield* fixture.service.sweepNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settle script is queued or running",
          });
          expect(fixture.gitInspections()).toBe(0);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        });
        yield* expectKept;
        expect(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id).toBe(effectId);
        yield* expectKept;
        expect(yield* outbox.succeed({ effectId, workerId })).toBe(true);
        yield* fixture.service.sweepNow;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }).pipe(
        Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory))),
      ),
    ),
  );

  it.effect("checks the parent's live settle script before scanning and again during removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const parent = shell({ settledAt: at(0), updatedAt: at(0) });
        let active = false;
        const fixture = yield* pausedMeasurementFixture().pipe(
          Effect.provide(
            Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
              isActive: (id, trigger) =>
                Effect.sync(() => active && id === parent.id && trigger === "settle"),
            }),
          ),
        );
        fixture.setThreads([
          parent,
          shell({
            id: ThreadId.make("child"),
            branch: "feature",
            worktreePath: fixture.worktree,
            lineage: {
              rootThreadId: parent.id,
              parentThreadId: parent.id,
              relationshipToParent: "subagent",
            },
          }),
        ]);
        yield* TestClock.adjust("61 seconds");
        const kept = { outcome: "kept", reason: "Settle script is queued or running" };
        const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        active = true;
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject(kept);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        const inspections = fixture.gitInspections();
        expect((yield* fixture.service.sweepNow).entries[0]).toMatchObject(kept);
        expect(fixture.gitInspections()).toBe(inspections);
        active = false;
        yield* fixture.service.sweepNow;
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );

  it.effect.each(["autoResumeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a live thread's legacy task folder that links a plain project folder", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        let removals = 0;
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: fixture.worktree,
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath: fixture.worktree,
              projectIsWorktree: false,
              repositories: [],
            }),
          remove: () =>
            Effect.sync(() => {
              removals += 1;
              return { removed: [], kept: [] };
            }),
        });
        const report = yield* fixture.service.sweepNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Links a plain project folder that cannot be restored",
        });
        expect(removals).toBe(0);
      }),
    ),
  );
  it.effect("keeps a task folder when settings change after its checks began", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        let removals = 0;
        fixture.setTaskFolders({
          find: () =>
            Effect.sync(() => {
              fixture.setSettings({ autoResumeLimitedThreads: true });
              return {
                root: fixture.worktree,
                projectId: ProjectId.make("project-1"),
                projectRoot: fixture.repo,
                anchor: fixture.repo,
                projectPath: fixture.worktree,
                projectIsWorktree: true,
                repositories: [],
              };
            }),
          remove: () =>
            Effect.sync(() => {
              removals += 1;
              return { removed: [], kept: [] };
            }),
        });
        const report = yield* fixture.service.sweepNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settings changed since check",
        });
        expect(removals).toBe(0);
      }),
    ),
  );
  it.effect.each([
    ["settings change", "Settings changed since check"],
    ["bisect starts", "Repository or branch changed since check"],
    ["HEAD advances", "Commit changed since check"],
  ] as const)("keeps a task folder's checkout when %s during measurement", ([change, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        fixture.setSettings({
          autoResumeLimitedThreads: false,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
            worktreeKeepWhen: "tracked-changes",
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: fixture.worktree,
              projectId: ProjectId.make("project-1"),
              projectRoot: fixture.repo,
              anchor: fixture.repo,
              projectPath: fixture.worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: (input) =>
            Effect.gen(function* () {
              const verdict = yield* input.inspect!({
                worktreePath: fixture.worktree,
                repositoryPath: fixture.repo,
              });
              return {
                removed: [],
                kept:
                  verdict.keep === null ? [] : [{ path: fixture.worktree, reason: verdict.keep }],
              };
            }),
        });
        const untracked = `${fixture.worktree}/keep-me`;
        yield* fixture.fs.writeFileString(untracked, "local data");
        const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        if (change === "settings change") fixture.setSettings({ autoResumeLimitedThreads: true });
        if (change === "bisect starts")
          yield* fixture.command(fixture.worktree, ["bisect", "start"]);
        if (change === "HEAD advances")
          yield* fixture.command(fixture.worktree, ["commit", "--allow-empty", "-m", "later"]);
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(run);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
        });
        expect(yield* fixture.fs.readFileString(untracked)).toBe("local data");
      }),
    ),
  );
  it.effect.each([{ settledAt: null }, { settledAt: at(DAY_MS) }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect(
    "batches shared worktree bindings and settlement ancestors into one filtered snapshot per revalidation",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const parentId = ThreadId.make("thread-parent");
          const ownerId = ThreadId.make("thread-child-owner");
          const archivedSiblingId = ThreadId.make("thread-child-archived");
          const parent = shell({
            id: parentId,
            lineage: {
              rootThreadId: parentId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            settledAt: at(0),
            updatedAt: at(-2 * DAY_MS),
          });
          const owner = shell({
            id: ownerId,
            branch: "feature",
            worktreePath: fixture.worktree,
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent",
            },
            settledAt: null,
            updatedAt: at(-2 * DAY_MS),
          });
          const archivedSibling = shell({
            id: archivedSiblingId,
            branch: "feature",
            worktreePath: fixture.worktree,
            lineage: {
              rootThreadId: parentId,
              parentThreadId: ownerId,
              relationshipToParent: "subagent",
            },
            archivedAt: at(-DAY_MS),
            settledAt: null,
            updatedAt: at(-2 * DAY_MS),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([parent, owner, archivedSibling]);
          const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          // Mutate the archived sibling sharing the path during measurement.
          fixture.setThreads([
            parent,
            owner,
            { ...archivedSibling, latestUserMessageAt: at(DAY_MS) },
          ]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          expect(fixture.getThreadShellCalls()).toBe(0);
          expect(fixture.revalidationBatches().length).toBeGreaterThanOrEqual(2);
          for (const batch of fixture.revalidationBatches()) {
            expect(new Set(batch)).toEqual(new Set([ownerId, archivedSiblingId, parentId]));
          }
        }),
      ),
  );
  it.effect(
    "keeps a checkout when parent settlement changes during measurement via batched revalidation",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const parentId = ThreadId.make("thread-parent-settle");
          const childId = ThreadId.make("thread-child-settle");
          const parent = shell({
            id: parentId,
            lineage: {
              rootThreadId: parentId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            settledAt: at(0),
            updatedAt: at(-2 * DAY_MS),
          });
          const child = shell({
            id: childId,
            branch: "feature",
            worktreePath: fixture.worktree,
            lineage: {
              rootThreadId: parentId,
              parentThreadId: parentId,
              relationshipToParent: "subagent",
            },
            settledAt: null,
            updatedAt: at(-2 * DAY_MS),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([parent, child]);
          const run = yield* fixture.service.sweepNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...parent, settledAt: null }, child]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe("Parent settlement changed since check");
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
          expect(fixture.getThreadShellCalls()).toBe(0);
          for (const batch of fixture.revalidationBatches()) {
            expect(new Set(batch)).toEqual(new Set([childId, parentId]));
          }
        }),
      ),
  );

  it.effect.each(["completed", "completed-moved-parent", "pending"] as const)(
    "reclaims a deleted pending target only when fenced sharers are completed (%s)",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnDelete: true,
        });
        const ownerId = ThreadId.make("deleted-pending-target");
        const middleId = ThreadId.make("moved-intermediate-parent");
        const sharerId = ThreadId.make("fenced-sharer");
        const fence = (status: "pending" | "completed") => ({
          status,
          root: fixture.worktree,
          deleteBranch: true,
          checkouts: [],
          branches: [],
        });
        fixture.setDeletedThreads([
          shell({
            id: ownerId,
            branch: "feature",
            worktreePath: fixture.worktree,
            lineage: {
              rootThreadId: ownerId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            deletedAt: at(-DAY_MS),
            worktreeCleanupState: fence("pending"),
          }),
        ]);
        const sharerFenceStatus = scenario === "pending" ? "pending" : "completed";
        const middle =
          scenario === "completed-moved-parent"
            ? [
                shell({
                  id: middleId,
                  branch: "other",
                  worktreePath: `${fixture.worktree}-elsewhere`,
                  lineage: {
                    rootThreadId: ownerId,
                    parentThreadId: ownerId,
                    relationshipToParent: "subagent",
                  },
                  status: "completed",
                }),
              ]
            : [];
        fixture.setThreads([
          ...middle,
          shell({
            id: sharerId,
            branch: "feature",
            worktreePath: fixture.worktree,
            lineage: {
              rootThreadId: ownerId,
              parentThreadId: scenario === "completed-moved-parent" ? middleId : ownerId,
              relationshipToParent: "subagent",
            },
            status: "completed",
            worktreeCleanupState: fence(sharerFenceStatus),
          }),
        ]);
        const report = yield* fixture.service.sweepNow;
        const removed = scenario !== "pending";
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
        expect(report.entries.find((entry) => entry.threadId === ownerId)).toMatchObject({
          outcome: removed ? "removed" : "kept",
          ...(removed ? {} : { reason: "Thread is running or has pending work" }),
        });
      }).pipe(Effect.provide(cleanupTestLayer)),
  );
});
