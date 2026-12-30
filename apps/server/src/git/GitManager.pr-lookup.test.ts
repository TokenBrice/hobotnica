import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import { SourceControlProviderError, SourceControlProviderKind } from "@hobotnica/contracts";
import { pullRequestRepositoryKey } from "./GitManager.prMatching.ts";
import {
  type FakeChangeRequest,
  listed,
  listedSelectors,
  makeTempDir,
  runGit,
  initRepo,
  createBareRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  createFakeSourceControlProvider,
  fullStatus,
  makeManager,
  layerGitManagerTest,
} from "./GitManager.testkit.ts";

it.layer(layerGitManagerTest)("GitManager", (it) => {
  it.effect("branch PR lookup notifies linked threads when draft status changes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/draft-status"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/draft-status"]);
      const drafts = [false, true, true, false, false, true];
      const pullRequest: FakeChangeRequest = {
        number: 1,
        title: "Draft status",
        url: "https://github.com/pingdotgg/codething-mvp/pull/1",
        baseRefName: "main",
        headRefName: "feature/draft-status",
        state: "open",
      };
      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            ...drafts.map((isDraft) => [{ ...pullRequest, isDraft }]),
            [
              {
                ...pullRequest,
                number: 2,
                url: "https://github.com/pingdotgg/codething-mvp/pull/2",
                state: "merged",
              },
            ],
          ],
        },
      });
      const changes = yield* manager.subscribePullRequestStateChanges;
      for (const isDraft of drafts) {
        const pr = yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/draft-status" },
          { refresh: true },
        );
        expect(pr?.isDraft === true).toBe(isDraft);
      }
      // A different PR ends collection without waiting on a background stream consumer.
      yield* manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/draft-status" },
        { refresh: true },
      );
      const events = yield* Stream.runCollect(
        changes.pipe(Stream.takeUntil((event) => event.number === 2, { excludeLast: true })),
      );
      expect(events).toEqual([
        { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
        { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
        { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
      ]);
    }),
  );

  it.effect("a settled branch PR is rechecked only when the branch moves or every 15 minutes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/settled"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/settled"]);
      const pullRequest = (number: number, state: "open" | "merged"): FakeChangeRequest => ({
        number,
        title: "Settled",
        url: `https://github.com/pingdotgg/codething-mvp/pull/${number}`,
        baseRefName: "main",
        headRefName: "feature/settled",
        state,
        updatedAt: `2026-04-0${number}T15:00:00Z`,
      });
      const gitCommands: string[] = [];
      const { manager } = yield* makeManager({
        gitCommands,
        providerScenario: {
          prListSequence: [
            [pullRequest(1, "merged")],
            [pullRequest(1, "merged")],
            [pullRequest(1, "merged")],
          ],
          prListOtherwise: [pullRequest(2, "open")],
        },
      });
      const lookup = manager.branchPullRequest({ cwd: repoDir, branch: "feature/settled" });
      const freshLookups = () => gitCommands.filter((args) => args === "remote").length;

      expect((yield* lookup)?.state).toBe("merged");
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect((yield* lookup)?.state).toBe("merged");
      expect(gitCommands.map((args) => args.split(" ", 1)[0]).toSorted()).toEqual([
        "config",
        "config",
        "for-each-ref",
        "for-each-ref",
      ]);
      expect(freshLookups()).toBe(0);
      gitCommands.length = 0;
      yield* manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/settled" },
        { confirmTerminal: false },
      );
      expect(gitCommands).toEqual([]);

      NodeFS.writeFileSync(NodePath.join(repoDir, "settled.txt"), "new work\n");
      yield* runGit(repoDir, ["add", "settled.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "New work"]);
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect(freshLookups()).toBe(1);
      gitCommands.length = 0;
      yield* lookup;
      expect(freshLookups()).toBe(0);

      // Remembered git state expires after 5 minutes; that rereads git without a recheck.
      yield* TestClock.adjust("10 minutes");
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect(freshLookups()).toBe(1);

      yield* TestClock.adjust("5 minutes");
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect(freshLookups()).toBe(2);

      // A new PR from the reused branch shows on the next host query.
      yield* TestClock.adjust("5 minutes");
      expect((yield* lookup)?.number).toBe(2);
    }),
  );

  it.effect("branch PR lookup uses a saved tracked branch without changing checkout", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/saved-branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/saved-branch"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 216,
                title: "Saved branch PR",
                url: "https://github.com/pingdotgg/t3code/pull/216",
                baseRefName: "main",
                headRefName: "feature/saved-branch",
                headSha: "a".repeat(40),
                state: "open",
                updatedAt: "2026-04-03T15:00:00Z",
              },
            ],
          ],
        },
      });

      const pullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/saved-branch",
      });

      expect(pullRequest).toMatchObject({
        number: 216,
        title: "Saved branch PR",
        url: "https://github.com/pingdotgg/t3code/pull/216",
        baseRef: "main",
        headRef: "feature/saved-branch",
        headSha: "a".repeat(40),
        state: "open",
        closedAt: null,
        mergedAt: null,
        updatedAt: "2026-04-03T15:00:00.000Z",
      });
      expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
    }),
  );

  it.effect("branch PR lookup uses the default branch from a non-origin remote", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "upstream", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "upstream", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "develop"]);
      yield* runGit(repoDir, ["push", "-u", "upstream", "develop"]);
      yield* runGit(remoteDir, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
      yield* runGit(repoDir, ["remote", "set-head", "upstream", "develop"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 221,
                title: "Merged main PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/221",
                baseRefName: "develop",
                headRefName: "main",
                state: "merged",
                mergedAt: "2026-04-07T15:00:00Z",
                updatedAt: "2026-04-08T15:00:00Z",
              },
            ],
          ],
        },
      });

      const pullRequest = yield* manager.branchPullRequest({ cwd: repoDir, branch: "main" });

      expect(pullRequest).toMatchObject({
        state: "merged",
        closedAt: null,
        mergedAt: "2026-04-07T15:00:00Z",
        updatedAt: "2026-04-08T15:00:00.000Z",
      });
    }),
  );

  it.effect("branch PR lookup uses the saved name after the local branch is deleted", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/deleted-local-branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/deleted-local-branch"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/deleted-local-branch"]);
      yield* runGit(repoDir, ["branch", "feature/deleted-local-branch/child"]);
      yield* runGit(repoDir, [
        "branch",
        "--set-upstream-to",
        "origin/main",
        "feature/deleted-local-branch/child",
      ]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 217,
                title: "Deleted local branch PR",
                url: "https://github.com/pingdotgg/t3code/pull/217",
                baseRefName: "main",
                headRefName: "feature/deleted-local-branch",
                state: "merged",
                updatedAt: "2026-04-04T15:00:00Z",
              },
            ],
          ],
        },
      });

      const pullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/deleted-local-branch",
      });

      expect(pullRequest).toMatchObject({
        state: "merged",
        closedAt: null,
        mergedAt: null,
        updatedAt: "2026-04-04T15:00:00.000Z",
      });
      expect(listedSelectors(providerCalls).includes("feature/deleted-local-branch")).toBe(true);
    }),
  );

  it.effect("branch PR lookup rejects ambiguous deleted-branch remote refs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/ambiguous-remote"]);
      yield* runGit(repoDir, ["push", "origin", "feature/ambiguous-remote"]);
      yield* runGit(repoDir, ["push", "fork", "feature/ambiguous-remote"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/ambiguous-remote"]);
      const { manager, providerCalls } = yield* makeManager();

      const error = yield* manager
        .branchPullRequest({ cwd: repoDir, branch: "feature/ambiguous-remote" })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitManagerError",
        detail: "Multiple remotes track feature/ambiguous-remote. Its pull request is ambiguous.",
      });
      expect(providerCalls).toHaveLength(0);
    }),
  );

  it.effect("branch PR lookup does not reuse a cached PR after the remote is repointed", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originalRemoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/repointed-lookup"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/repointed-lookup"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:old-owner/old-repository.git",
        originalRemoteDir,
      );
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 219,
                title: "Old repository PR",
                url: "https://github.com/old-owner/old-repository/pull/219",
                baseRefName: "main",
                headRefName: "feature/repointed-lookup",
                state: "merged",
                updatedAt: "2026-04-06T15:00:00Z",
              },
            ],
            [],
          ],
        },
      });

      const first = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/repointed-lookup",
      });
      expect(first?.state).toBe("merged");

      const replacementRemoteDir = yield* createBareRemote();
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:new-owner/new-repository.git",
        replacementRemoteDir,
      );

      const second = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/repointed-lookup",
      });

      expect(second).toBeNull();
      expect(listed(providerCalls)).toHaveLength(2);
    }),
  );

  it.effect(
    "branch PR lookup reads remotes, branch remote config, and remote URLs at most once per lookup",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/pingdotgg/t3code.git",
          remoteDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "local work\n");
        yield* runGit(repoDir, ["add", "feature.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local work"]);

        const gitCommands: string[] = [];
        const { manager, providerCalls } = yield* makeManager({
          gitCommands,
          providerScenario: {
            prListByHeadSelector: {
              "feature/no-upstream": [
                {
                  number: 409,
                  title: "Fork PR",
                  url: "https://github.com/pingdotgg/t3code/pull/409",
                  baseRefName: "main",
                  headRefName: "feature/no-upstream",
                  state: "open",
                  headRepositoryNameWithOwner: "contributor/t3code",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
              "feature/fork-no-upstream": [
                {
                  number: 410,
                  title: "Warm fork PR",
                  url: "https://github.com/pingdotgg/t3code/pull/410",
                  baseRefName: "main",
                  headRefName: "feature/fork-no-upstream",
                  state: "open",
                  headRepositoryNameWithOwner: "contributor/t3code",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
          },
        });

        const countMatching = (predicate: (cmd: string) => boolean) =>
          gitCommands.filter(predicate).length;

        const unpublished = yield* manager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/no-upstream",
        });
        expect(unpublished).toBeNull();
        expect(listed(providerCalls)).toHaveLength(0);
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get -- branch.feature/no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(1);
        expect(gitCommands.length).toBeLessThanOrEqual(9);

        // Unpublished refresh lookup does not query the provider, so it keeps the 9-git budget.
        gitCommands.length = 0;
        expect(
          yield* manager.branchPullRequest(
            { cwd: repoDir, branch: "feature/no-upstream" },
            { refresh: true },
          ),
        ).toBeNull();
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get -- branch.feature/no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(1);
        expect(gitCommands.length).toBeLessThanOrEqual(9);

        // External remote added while remembered remotes TTL (<5m) is still warm must still be seen
        // by the loader on a default (!freshGitState) lookup for another branch, with one git remote.
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork",
          "https://github.com/contributor/t3code.git",
          forkDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/fork-no-upstream"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "fork-only.txt"), "fork work\n");
        yield* runGit(repoDir, ["add", "fork-only.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork work"]);
        yield* runGit(repoDir, ["push", "fork", "feature/fork-no-upstream"]);
        yield* TestClock.adjust("2 minutes");
        gitCommands.length = 0;

        const warmForkPr = yield* manager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/fork-no-upstream",
        });
        expect(warmForkPr?.number).toBe(410);
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get -- branch.feature/fork-no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(1);
        // Fork URL is cold in the TTL map, so post-provider identity re-reads it to catch repoints.
        expect(countMatching((cmd) => cmd === "config --get-all remote.fork.url")).toBe(2);

        // Published refresh lookup re-reads remote URLs after querying the provider so external
        // remote repoints during the network call are still caught.
        yield* runGit(repoDir, ["checkout", "feature/no-upstream"]);
        yield* runGit(repoDir, ["push", "-u", "fork", "feature/no-upstream"]);
        gitCommands.length = 0;

        const forkPr = yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/no-upstream" },
          { refresh: true },
        );
        expect(forkPr?.number).toBe(409);
        expect(listedSelectors(providerCalls)).toContain("feature/no-upstream");
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get -- branch.feature/no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config --get-all remote.origin.url")).toBe(2);
        expect(countMatching((cmd) => cmd === "config --get-all remote.fork.url")).toBe(2);
      }),
  );

  it.effect(
    "branch PR lookup drops its per-lookup memo when invalidateStatus bumps the epoch mid-lookup",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originalRemoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:old-owner/old-repository.git",
          originalRemoteDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/mid-lookup-epoch"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "epoch.txt"), "change\n");
        yield* runGit(repoDir, ["add", "epoch.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Epoch test"]);

        const replacementRemoteDir = yield* createBareRemote();
        const gitCommands: string[] = [];
        const gate = {
          matches: (args: ReadonlyArray<string>) =>
            args[0] === "for-each-ref" &&
            args.includes("refs/heads/feature/mid-lookup-epoch") &&
            args.some((arg) => arg.startsWith("refs/remotes/")),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { manager } = yield* makeManager({
          gitCommands,
          gitSpawnGate: gate,
          providerScenario: {
            prListByHeadSelector: {
              "feature/mid-lookup-epoch": [
                {
                  number: 512,
                  title: "New repo PR",
                  url: "https://github.com/new-owner/new-repository/pull/512",
                  baseRefName: "main",
                  headRefName: "feature/mid-lookup-epoch",
                  state: "open",
                  headRepositoryNameWithOwner: "new-owner/new-repository",
                  headRepositoryOwnerLogin: "new-owner",
                },
              ],
            },
          },
        });

        const inFlight = yield* Effect.forkChild(
          manager.branchPullRequest({ cwd: repoDir, branch: "feature/mid-lookup-epoch" }),
        );
        yield* Deferred.await(gate.reached);

        // After resolveBranchHeadContext has already read origin's old URL into the per-lookup memo,
        // repoint origin, publish the branch, and bump the lookup epoch via invalidateStatus.
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:new-owner/new-repository.git",
          replacementRemoteDir,
        );
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/mid-lookup-epoch"]);
        yield* manager.invalidateStatus(repoDir);
        gitCommands.length = 0;
        yield* Deferred.succeed(gate.release, undefined);

        const raced = yield* Fiber.join(inFlight);
        expect(raced?.number).toBe(512);
        expect(raced?.repositoryKey).toBe("github.com/new-owner/new-repository");
        expect(gitCommands).toContain("config --get-all remote.origin.url");
      }),
  );

  it.effect(
    "default branch PR lookup re-reads origin URL after a provider query to catch mid-query repoints",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originalRemoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:old-owner/old-repository.git",
          originalRemoteDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/mid-provider-repoint"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "repoint.txt"), "change\n");
        yield* runGit(repoDir, ["add", "repoint.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Repoint test"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/mid-provider-repoint"]);

        const replacementRemoteDir = yield* createBareRemote();
        const providerReached = yield* Deferred.make<void>();
        const providerRelease = yield* Deferred.make<void>();
        const { service: github } = createFakeSourceControlProvider({
          prListSequence: [
            [
              {
                number: 511,
                title: "Old repo PR",
                url: "https://github.com/old-owner/old-repository/pull/511",
                baseRefName: "main",
                headRefName: "feature/mid-provider-repoint",
                state: "open",
                headRepositoryNameWithOwner: "old-owner/old-repository",
                headRepositoryOwnerLogin: "old-owner",
              },
            ],
            [
              {
                number: 513,
                title: "New repo PR",
                url: "https://github.com/new-owner/new-repository/pull/513",
                baseRefName: "main",
                headRefName: "feature/mid-provider-repoint",
                state: "open",
                headRepositoryNameWithOwner: "new-owner/new-repository",
                headRepositoryOwnerLogin: "new-owner",
              },
            ],
          ],
        });
        let providerCallCount = 0;
        const { manager } = yield* makeManager({
          sourceControlProvider: {
            ...github,
            listChangeRequests: (input) =>
              Effect.gen(function* () {
                providerCallCount += 1;
                if (providerCallCount === 1) {
                  yield* Deferred.succeed(providerReached, undefined);
                  yield* Deferred.await(providerRelease);
                }
                return yield* github.listChangeRequests(input);
              }),
          },
        });

        const inFlight = yield* Effect.forkChild(
          manager.branchPullRequest({ cwd: repoDir, branch: "feature/mid-provider-repoint" }),
        );
        yield* Deferred.await(providerReached);

        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:new-owner/new-repository.git",
          replacementRemoteDir,
        );
        yield* Deferred.succeed(providerRelease, undefined);

        const raced = yield* Fiber.join(inFlight);
        expect(providerCallCount).toBe(2);
        expect(raced?.number).toBe(513);
        expect(raced?.repositoryKey).toBe("github.com/new-owner/new-repository");
      }),
  );

  // regression: #8600 settle threads server-side
  it.effect("branch PR lookup propagates provider failures", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/lookup-failure"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/lookup-failure"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          failWith: "The host is signed out.",
        },
      });

      const error = yield* manager
        .branchPullRequest({ cwd: repoDir, branch: "feature/lookup-failure" })
        .pipe(Effect.flip);

      expect(error._tag).toBe("SourceControlProviderError");
      const refreshError = yield* manager
        .branchPullRequest({ cwd: repoDir, branch: "feature/lookup-failure" }, { refresh: true })
        .pipe(Effect.flip);
      expect(refreshError._tag).toBe("SourceControlProviderError");
      expect(listed(providerCalls)).toHaveLength(1);
    }),
  );

  it.each([
    [
      "https://github.example.com/team/repository/pull/42?tab=files",
      "github.example.com/team/repository",
    ],
    ["https://github.example.com/team/repository/issues/42", null],
  ] as const)("reads the repository from the returned PR URL %s", (url, expected) => {
    expect(pullRequestRepositoryKey(url)).toBe(expected);
  });

  it.effect("branch PR lookup ignores the PR of a local branch the branch tracks", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "develop"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
      // `--track` from a local branch, or `branch.autoSetupMerge=always`, records remote ".".
      yield* runGit(repoDir, ["checkout", "-b", "feature/local-base", "--track", "develop"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            develop: [
              {
                number: 61,
                title: "Release develop",
                url: "https://github.com/pingdotgg/codething-mvp/pull/61",
                baseRefName: "main",
                headRefName: "develop",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
            // Someone else's branch of the same name; this one was never pushed.
            "feature/local-base": [
              {
                number: 62,
                title: "Another local base",
                url: "https://github.com/pingdotgg/codething-mvp/pull/62",
                baseRefName: "main",
                headRefName: "feature/local-base",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
          },
        },
      });

      const status = yield* fullStatus(manager, { cwd: repoDir });
      expect(status.refName).toBe("feature/local-base");
      expect(status.pr).toBeNull();
      expect(listedSelectors(providerCalls).includes("develop")).toBe(false);

      const branchPullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/local-base",
      });
      expect(branchPullRequest).toBeNull();
    }),
  );

  it.effect(
    "scopes branchPullRequest remote tracking ref lookup to targeted refs/remotes/<remote>/<branch>",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-targeted-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/remote-only"]);
        yield* runGit(repoDir, ["push", "origin", "feature/remote-only"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "feature/remote-only"]);

        const gitCommands: string[] = [];
        const { manager } = yield* makeManager({
          gitCommands,
          providerScenario: { prListByHeadSelector: {} },
        });
        yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/remote-only" });

        expect(
          gitCommands.includes(
            "for-each-ref --format=%(refname) -- refs/remotes/origin/feature/remote-only",
          ),
        ).toBe(true);
        expect(gitCommands.includes("for-each-ref --format=%(refname) refs/remotes")).toBe(false);
      }),
  );

  it.effect("keeps PR lookup failure exponential backoff streak across invalidateStatus", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-backoff-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/backoff"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/backoff"]);

      let listCalls = 0;
      const { service: baseProvider } = createFakeSourceControlProvider();
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...baseProvider,
          listChangeRequests: () =>
            Effect.suspend(() => {
              listCalls += 1;
              return Effect.fail(
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "listChangeRequests",
                  cwd: repoDir,
                  detail: "rate limited",
                }),
              );
            }),
        },
      });

      // Failure #1 -> 20s TTL (streak = 1).
      yield* Effect.flip(manager.branchPullRequest({ cwd: repoDir, branch: "feature/backoff" }));
      expect(listCalls).toBe(1);
      // Invalidate bumps the lookup epoch; the failure streak must survive across epochs.
      yield* manager.invalidateStatus(repoDir);
      // Failure #2 -> 40s TTL (streak = 2).
      yield* Effect.flip(manager.branchPullRequest({ cwd: repoDir, branch: "feature/backoff" }));
      expect(listCalls).toBe(2);
      // After 25s (< 40s streak-2 TTL, > 20s streak-1 TTL), cache still suppresses a 3rd call.
      yield* TestClock.adjust("25 seconds");
      yield* Effect.flip(manager.branchPullRequest({ cwd: repoDir, branch: "feature/backoff" }));
      expect(listCalls).toBe(2);
      // After 20 more seconds (45s > 40s), the 3rd attempt runs.
      yield* TestClock.adjust("20 seconds");
      yield* Effect.flip(manager.branchPullRequest({ cwd: repoDir, branch: "feature/backoff" }));
      expect(listCalls).toBe(3);
    }),
  );
});
