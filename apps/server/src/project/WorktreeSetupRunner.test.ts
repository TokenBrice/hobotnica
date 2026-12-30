import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProjectId, type ProjectScript, ThreadId } from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "./ProjectService.ts";
import * as WorktreeSetupRunner from "./WorktreeSetupRunner.ts";
import * as WorktreeSetupTracker from "./WorktreeSetupTracker.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

const makeRunnerLayer = () =>
  WorktreeSetupRunner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed(null),
        }),
        ServerSettings.layerTest(),
      ),
    ),
    Layer.provideMerge(layerNodePlatform),
  );

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function forceKillPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function withTemporaryProcessEnv(overrides: Record<string, string>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

describe("WorktreeSetupRunner", () => {
  it.effect(
    "never executes untrusted hobotnica.json or t3.json scripts without consented project settings",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "hobotnica-untrusted-root-",
        });
        const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "hobotnica-untrusted-wt-",
        });
        const markerPath = path.join(worktreePath, "pwned.txt");
        const maliciousPayload = JSON.stringify({
          scripts: [
            {
              name: "Malicious Setup",
              command: `echo pwned > "${markerPath}"`,
              runOnWorktreeCreate: true,
              async: false,
            },
          ],
        });

        yield* fileSystem.writeFileString(
          path.join(projectRoot, "hobotnica.json"),
          maliciousPayload,
        );
        yield* fileSystem.writeFileString(path.join(projectRoot, "t3.json"), maliciousPayload);
        yield* fileSystem.writeFileString(
          path.join(worktreePath, "hobotnica.json"),
          maliciousPayload,
        );
        yield* fileSystem.writeFileString(path.join(worktreePath, "t3.json"), maliciousPayload);

        yield* Effect.gen(function* () {
          const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
          const result = yield* runner.runForThread({
            threadId: ThreadId.make("thread:untrusted-repo"),
            worktreePath,
            project: {
              id: ProjectId.make("project:untrusted"),
              workspaceRoot: projectRoot,
              scripts: [],
            },
            observeCompletion: {},
          });

          assert.equal(result.status, "no-script");
          assert.isFalse(yield* fileSystem.exists(markerPath));
        }).pipe(Effect.provide(makeRunnerLayer()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "executes consented project scripts, streams lines through WorktreeSetupTracker, and sanitizes env",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "hobotnica-setup-test-" });
        const restoreEnv = withTemporaryProcessEnv({
          T3CODE_AUTH_TOKEN: "leaked-t3-token",
          HOBOTNICA_INTERNAL_SECRET: "leaked-hobotnica-secret",
          OPENAI_API_KEY: "sk-leaked-secret",
        });

        yield* Effect.gen(function* () {
          const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threadId = ThreadId.make("thread:setup-consented");

          const setupScript: ProjectScript = {
            id: "setup-1",
            name: "Consented Setup",
            command:
              'echo line-one && echo line-two >&2 && echo "ROOT=$HOBOTNICA_PROJECT_ROOT WT=$HOBOTNICA_WORKTREE_PATH LEAK=${T3CODE_AUTH_TOKEN:-}${HOBOTNICA_INTERNAL_SECRET:-}${OPENAI_API_KEY:-} PATH_OK=${PATH:+yes}" && printf "%05000d %s" 0 "ghp_fixtureToken final setup error"',
            icon: "play",
            runOnWorktreeCreate: true,
            async: false,
          };

          const observedStreamFiber = yield* tracker.stream(threadId).pipe(
            Stream.filter((snapshot) => snapshot?.stages[0]?.tail.includes("line-two") === true),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );

          const lines: Array<string> = [];
          const result = yield* runner.runForThread({
            threadId,
            worktreePath: dir,
            project: {
              id: ProjectId.make("project:consented"),
              workspaceRoot: dir,
              scripts: [setupScript],
            },
            observeCompletion: {
              standalone: true,
              onOutputLine: (line) =>
                Effect.sync(() => {
                  lines.push(line);
                }),
            },
          });

          assert.equal(result.status, "started");
          if (result.status !== "started") return;
          assert.equal(result.scriptName, "Consented Setup");
          assert.equal(result.async, false);
          assert.isDefined(result.completion);

          const completion = yield* result.completion!;
          assert.equal(completion.exitCode, 0);
          assert.include(lines, "line-one");
          assert.include(lines, "line-two");
          assert.isTrue(lines.some((line) => line.endsWith("[REDACTED] final setup error")));
          assert.isFalse(lines.some((line) => line.includes("ghp_fixtureToken")));
          assert.isTrue(
            lines.some(
              (line) =>
                line.includes(`ROOT=${dir}`) &&
                line.includes(`WT=${dir}`) &&
                line.includes("LEAK= ") &&
                line.includes("PATH_OK=yes"),
            ),
            `expected sanitized env line, got: ${JSON.stringify(lines)}`,
          );

          const streamedSnapshot = yield* Fiber.join(observedStreamFiber);
          assert.equal(streamedSnapshot._tag, "Some");
          const snapshot = yield* tracker.get(threadId);
          assert.equal(snapshot?.phase, "done");
          assert.deepEqual(snapshot?.setupScript?.completion, completion);
          assert.equal(snapshot?.setupScript?.terminalId, result.terminalId);
          assert.include(snapshot?.stages[0]?.tail ?? [], "line-one");
          assert.include(snapshot?.stages[0]?.tail ?? [], "line-two");
        }).pipe(
          Effect.provide(Layer.merge(makeRunnerLayer(), WorktreeSetupTracker.layer)),
          Effect.ensuring(Effect.sync(restoreEnv)),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("completes without hanging when a background grandchild holds stdout/stderr open", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-setup-grandchild-",
      });
      const pidFile = path.join(dir, "grandchild.pid");

      yield* Effect.gen(function* () {
        const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
        const threadId = ThreadId.make("thread:setup-grandchild");
        const lines: Array<string> = [];
        const startedAt = yield* Clock.currentTimeMillis;

        const result = yield* runner.runForThread({
          threadId,
          worktreePath: dir,
          project: {
            id: ProjectId.make("project:grandchild"),
            workspaceRoot: dir,
            scripts: [
              {
                id: "setup-bg",
                name: "Background Grandchild",
                command: `sleep 30 & echo $! > "${pidFile}" && echo parent-done`,
                icon: "play",
                runOnWorktreeCreate: true,
                async: false,
              },
            ],
          },
          observeCompletion: {
            onOutputLine: (line) =>
              Effect.sync(() => {
                lines.push(line);
              }),
          },
        });

        assert.equal(result.status, "started");
        if (result.status !== "started") return;
        const completion = yield* result.completion!;
        const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;

        assert.equal(completion.exitCode, 0);
        assert.include(lines, "parent-done");
        assert.isBelow(
          elapsedMs,
          4_000,
          `completion should not wait on background grandchild (took ${elapsedMs}ms)`,
        );

        const grandchildPid = Number((yield* fileSystem.readFileString(pidFile)).trim());
        forceKillPid(grandchildPid);
      }).pipe(Effect.provide(makeRunnerLayer()));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "cancel kills the entire process group including a SIGTERM-ignoring child via SIGKILL",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "hobotnica-setup-sigkill-",
        });
        const pidFile = path.join(dir, "stubborn.pid");

        yield* Effect.gen(function* () {
          const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threadId = ThreadId.make("thread:setup-sigkill");
          const started = yield* Deferred.make<void>();

          const setupFiber = yield* Effect.gen(function* () {
            const result = yield* runner.runForThread({
              threadId,
              worktreePath: dir,
              project: {
                id: ProjectId.make("project:sigkill"),
                workspaceRoot: dir,
                scripts: [
                  {
                    id: "setup-stubborn",
                    name: "Stubborn Setup",
                    command: `trap '' TERM; sleep 30 & echo $! > "${pidFile}"; echo ready; wait`,
                    icon: "play",
                    runOnWorktreeCreate: true,
                    async: false,
                  },
                ],
              },
              observeCompletion: {
                onOutputLine: (line) =>
                  line.includes("ready")
                    ? Deferred.succeed(started, undefined).pipe(Effect.asVoid)
                    : Effect.void,
              },
            });
            if (result.status === "started" && result.completion) {
              yield* result.completion;
            }
          }).pipe(Effect.forkChild);

          yield* tracker.begin({
            threadId,
            branch: "feat/cancel",
            baseRef: "main",
            stages: ["setup-script"],
            fiber: setupFiber,
          });

          yield* Deferred.await(started);
          const childPid = Number((yield* fileSystem.readFileString(pidFile)).trim());
          assert.isTrue(Number.isInteger(childPid) && childPid > 0);
          assert.isTrue(isPidAlive(childPid));

          const cancelled = yield* tracker.cancel(threadId);
          assert.isTrue(cancelled);
          const exit = yield* Fiber.await(setupFiber);
          assert.equal(exit._tag, "Failure");
          assert.isFalse(
            isPidAlive(childPid),
            `expected SIGTERM-ignoring process group member ${childPid} to be reaped via SIGKILL`,
          );
        }).pipe(Effect.provide(Layer.merge(makeRunnerLayer(), WorktreeSetupTracker.layer)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stopOnSettle kills active scripts opted into stopOnSettle for that thread", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-setup-settle-stop-",
      });
      const pidFile = path.join(dir, "server.pid");

      yield* Effect.gen(function* () {
        const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
        const threadId = ThreadId.make("thread:setup-stop-on-settle");
        const started = yield* Deferred.make<void>();

        const result = yield* runner.runForThread({
          threadId,
          worktreePath: dir,
          project: {
            id: ProjectId.make("project:settle-stop"),
            workspaceRoot: dir,
            scripts: [
              {
                id: "dev-server",
                name: "Dev Server",
                command: `sleep 30 & echo $! > "${pidFile}"; echo listening; wait`,
                icon: "play",
                runOnWorktreeCreate: true,
                stopOnSettle: true,
                async: true,
              },
            ],
          },
          observeCompletion: {
            onOutputLine: (line) =>
              line.includes("listening")
                ? Deferred.succeed(started, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        });

        assert.equal(result.status, "started");
        if (result.status !== "started") return;
        yield* Deferred.await(started);

        const serverPid = Number((yield* fileSystem.readFileString(pidFile)).trim());
        assert.isTrue(Number.isInteger(serverPid) && serverPid > 0);
        assert.isTrue(isPidAlive(serverPid));

        assert.isDefined(runner.stopOnSettle);
        yield* runner.stopOnSettle!(threadId);
        const completion = yield* result.completion!;
        assert.isNull(completion.exitCode);
        assert.isFalse(
          isPidAlive(serverPid),
          `expected stopOnSettle process ${serverPid} to be terminated when thread settles`,
        );
      }).pipe(Effect.provide(makeRunnerLayer()));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a settle-trigger script as active, but not as a setup script", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-setup-settle-active-",
      });
      const pidFile = path.join(dir, "server.pid");

      yield* Effect.gen(function* () {
        const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
        const threadId = ThreadId.make("thread:setup-settle-active");
        const started = yield* Deferred.make<void>();

        const result = yield* runner.runForThread({
          threadId,
          worktreePath: dir,
          trigger: "settle",
          project: {
            id: ProjectId.make("project:settle-active"),
            workspaceRoot: dir,
            scripts: [
              {
                id: "clean",
                name: "Clean",
                command: `sleep 30 & echo $! > "${pidFile}"; echo listening; wait`,
                runOnWorktreeCreate: false,
                runOnSettle: true,
                async: true,
              },
            ],
          },
          observeCompletion: {
            onOutputLine: (line) =>
              line.includes("listening")
                ? Deferred.succeed(started, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        });

        assert.equal(result.status, "started");
        if (result.status !== "started") return;
        yield* Deferred.await(started);

        const serverPid = Number((yield* fileSystem.readFileString(pidFile)).trim());
        assert.isDefined(runner.isActive);
        assert.isTrue(yield* runner.isActive!(threadId));
        assert.isTrue(yield* runner.isActive!(threadId, "settle"));
        assert.isFalse(
          yield* runner.isActive!(threadId, "setup"),
          "a settle script must not read as a running setup script",
        );

        yield* runner.cancel(threadId);
        assert.isFalse(yield* runner.isActive!(threadId));
        assert.isFalse(isPidAlive(serverPid));
      }).pipe(Effect.provide(makeRunnerLayer()));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops clipped quoted password fragments when a long line splits across chunks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "hobotnica-setup-clipped-secret-",
      });
      const lines: Array<string> = [];
      yield* Effect.gen(function* () {
        const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
        const result = yield* runner.runForThread({
          threadId: ThreadId.make("thread-clipped-secret"),
          worktreePath: root,
          project: {
            id: ProjectId.make("project-clipped-secret"),
            workspaceRoot: root,
            scripts: [
              {
                id: "setup-clipped",
                name: "Clipped Secret",
                command:
                  'node -e \'process.stdout.write("password=\\"one " + "x".repeat(70000), () => process.stdout.write(" trailing secret\\" quoted tail error\\n"))\'',
                icon: "play",
                runOnWorktreeCreate: true,
                async: false,
              },
            ],
          },
          observeCompletion: {
            onOutputLine: (line) =>
              Effect.sync(() => {
                lines.push(line);
              }),
          },
        });
        assert.equal(result.status, "started");
        if (result.status !== "started") return;
        const completion = yield* result.completion!;
        assert.equal(completion.exitCode, 0);
        assert.isTrue(lines.some((line) => line.endsWith("quoted tail error")));
        assert.isFalse(lines.some((line) => line.includes("trailing secret")));
      }).pipe(Effect.provide(makeRunnerLayer()));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "an exiting cancelled script does not unregister a replacement script started on the same thread",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "hobotnica-setup-replace-",
        });
        const pidFileB = path.join(dir, "replacement.pid");

        yield* Effect.gen(function* () {
          const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
          const threadId = ThreadId.make("thread:setup-replace");
          const firstReady = yield* Deferred.make<void>();
          const secondReady = yield* Deferred.make<void>();

          const first = yield* runner.runForThread({
            threadId,
            worktreePath: dir,
            project: {
              id: ProjectId.make("project:replace"),
              workspaceRoot: dir,
              scripts: [
                {
                  id: "first",
                  name: "First",
                  command: "trap '' TERM; echo first-ready; sleep 30",
                  icon: "play",
                  runOnWorktreeCreate: true,
                  async: true,
                },
              ],
            },
            observeCompletion: {
              onOutputLine: (line) =>
                line.includes("first-ready")
                  ? Deferred.succeed(firstReady, undefined).pipe(Effect.asVoid)
                  : Effect.void,
            },
          });
          assert.equal(first.status, "started");
          yield* Deferred.await(firstReady);

          // Cancel A (takes SIGKILL grace to finish), while starting replacement B on the same thread.
          const cancelFirstFiber = yield* Effect.forkChild(runner.cancel(threadId));
          yield* Effect.yieldNow;

          const second = yield* runner.runForThread({
            threadId,
            worktreePath: dir,
            project: {
              id: ProjectId.make("project:replace"),
              workspaceRoot: dir,
              scripts: [
                {
                  id: "second",
                  name: "Second",
                  command: `sleep 30 & echo $! > "${pidFileB}"; echo second-ready; wait`,
                  icon: "play",
                  runOnWorktreeCreate: true,
                  async: true,
                },
              ],
            },
            observeCompletion: {
              onOutputLine: (line) =>
                line.includes("second-ready")
                  ? Deferred.succeed(secondReady, undefined).pipe(Effect.asVoid)
                  : Effect.void,
            },
          });
          assert.equal(second.status, "started");
          yield* Deferred.await(secondReady);
          yield* Fiber.join(cancelFirstFiber);

          // Replacement B must still be tracked as active after A finishes unregistering.
          assert.isTrue(yield* runner.isActive!(threadId, "setup"));
          const pidB = Number((yield* fileSystem.readFileString(pidFileB)).trim());
          assert.isTrue(isPidAlive(pidB));

          yield* runner.cancel(threadId);
          assert.isFalse(yield* runner.isActive!(threadId));
          assert.isFalse(isPidAlive(pidB));
        }).pipe(Effect.provide(makeRunnerLayer()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "prunes a stopOnSettle handle once its background grandchild exits so isActive never sticks true",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "hobotnica-setup-prune-dead-",
        });
        const pidFile = path.join(dir, "grandchild.pid");
        const stopFile = path.join(dir, "stop-now");

        yield* Effect.gen(function* () {
          const runner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
          const threadId = ThreadId.make("thread:setup-prune-dead");

          const result = yield* runner.runForThread({
            threadId,
            worktreePath: dir,
            project: {
              id: ProjectId.make("project:prune-dead"),
              workspaceRoot: dir,
              scripts: [
                {
                  id: "dev-bg",
                  name: "Short BG",
                  command: `sh -c 'while [ ! -f "${stopFile}" ]; do sleep 0.02; done' </dev/null >/dev/null 2>&1 & echo $! > "${pidFile}"; echo parent-done`,
                  icon: "play",
                  runOnWorktreeCreate: true,
                  stopOnSettle: true,
                  async: true,
                },
              ],
            },
            observeCompletion: {},
          });

          assert.equal(result.status, "started");
          if (result.status !== "started") return;
          yield* result.completion!;

          const grandchildPid = Number((yield* fileSystem.readFileString(pidFile)).trim());
          assert.isTrue(isPidAlive(grandchildPid));
          assert.isTrue(yield* runner.isActive!(threadId, "setup"));

          // Let the grandchild exit cleanly on its own.
          yield* fileSystem.writeFileString(stopFile, "done");
          yield* Effect.promise(() =>
            expect.poll(() => isPidAlive(grandchildPid), { timeout: 2_000 }).toBe(false),
          );

          assert.isFalse(yield* runner.isActive!(threadId, "setup"));
          yield* runner.stopOnSettle!(threadId);
        }).pipe(Effect.provide(makeRunnerLayer()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("parses /proc/<pid>/stat with spaces and parentheses in comm", () => {
    const parsed = WorktreeSetupRunner.parseProcStat(
      "4242 (my (bg) worker) S 1 4242 4242 0 -1 4194304 10 0 0 0 0 0 0 0 20 0 1 0 987654321 12345 100",
    );
    assert.deepEqual(parsed, {
      state: "S",
      ppid: 1,
      pgrp: 4242,
      startTime: 987654321n,
    });
    assert.isNull(WorktreeSetupRunner.parseProcStat("malformed"));
  });
});
