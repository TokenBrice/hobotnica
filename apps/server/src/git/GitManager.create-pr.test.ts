import { type PullRequestActionInput, type PullRequestDetail } from "@hobotnica/contracts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";
import { ProjectId, SourceControlProviderError } from "@hobotnica/contracts";
import * as GitManager from "./GitManager.ts";
import {
  created,
  createFakeSourceControlProvider,
  makeTempDir,
  runGit,
  initRepo,
  createBareRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  fullStatus,
  makeManager,
  layerGitManagerTest,
} from "./GitManager.testkit.ts";

it.layer(layerGitManagerTest)("GitManager", (it) => {
  describe("createPullRequest and the repository's push hooks", () => {
    /** A feature branch with one unpushed commit, and hooks kept in the checkout as husky does. */
    const hookedRepo = Effect.fn(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["config", "core.hooksPath", ".husky"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/hooked"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "First commit"]);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".husky"));
      const ran = NodePath.join(yield* makeTempDir("t3code-hook-ran-"), "ran");
      const writeHook = (name: string, label = name) =>
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".husky", name),
          `#!/bin/sh\necho ${label} >> '${ran}'\n`,
          { mode: 0o755 },
        );
      const hooksRun = () =>
        NodeFS.existsSync(ran) ? [...new Set(NodeFS.readFileSync(ran, "utf8").split("\n"))] : [];
      const pushed = runGit(repoDir, ["ls-remote", "origin", "refs/heads/feature/hooked"]).pipe(
        Effect.map((result) => result.stdout.trim() !== ""),
      );
      const { manager } = yield* makeManager({
        providerScenario: { prListSequence: [[], [], [], []] },
      });
      const create = (pushHooks?: { readonly approvedDigest: string | null } | "off") =>
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          pushHooks,
        });
      const isRefusedForHooks = Schema.is(GitManager.GitPushHooksUnapprovedError);
      /** The create that was refused for its hooks, as the caller that asks would read it. */
      const refused = (pushHooks: { readonly approvedDigest: string | null }) =>
        create(pushHooks).pipe(
          Effect.flip,
          Effect.filterOrElse(isRefusedForHooks, (error) =>
            Effect.die(new Error(`Expected a refusal for the hooks, got ${error.message}`)),
          ),
        );
      return { repoDir, remoteDir, writeHook, hooksRun, pushed, create, refused };
    });

    it.effect("runs them for a caller that needs no approval", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        yield* repo.create();
        expect(repo.hooksRun()).toContain("pre-push");
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    it.effect("pushes nothing and runs none until they are approved", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        repo.writeHook("reference-transaction");
        const unapproved = yield* repo.refused({ approvedDigest: null });
        expect(unapproved).toMatchObject({
          _tag: "GitPushHooksUnapprovedError",
          branch: "feature/hooked",
          commands: [],
        });
        expect(unapproved.files.map((file) => NodeFS.realpathSync(file))).toEqual([
          NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "pre-push"),
          NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "reference-transaction"),
        ]);
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(false);

        // Approved as they are: both run, and the branch is pushed.
        yield* repo.create({ approvedDigest: unapproved.digest });
        expect(repo.hooksRun()).toEqual(
          expect.arrayContaining(["pre-push", "reference-transaction"]),
        );
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    it.effect("an approval does not carry to hooks edited afterwards", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        const first = yield* repo.refused({ approvedDigest: null });
        repo.writeHook("pre-push", "edited");
        const second = yield* repo.refused({ approvedDigest: first.digest });
        expect(second.digest).not.toBe(first.digest);
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(false);
      }),
    );

    it.effect("pushes with hooks off when asked to", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        repo.writeHook("reference-transaction");
        yield* repo.create("off");
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    // The remote's own hook runs while the push is under way, long after the hooks were read.
    const addsHookDuringPush = (repo: { readonly repoDir: string; readonly remoteDir: string }) => {
      const late = NodePath.join(repo.repoDir, ".husky", "reference-transaction");
      const ran = NodePath.join(
        repo.repoDir,
        "..",
        `late-hook-ran-${NodePath.basename(repo.repoDir)}`,
      );
      NodeFS.writeFileSync(
        NodePath.join(repo.remoteDir, "hooks", "pre-receive"),
        `#!/bin/sh\nprintf '#!/bin/sh\\necho late >> "%s"\\n' '${ran}' > '${late}'\nchmod +x '${late}'\n`,
        { mode: 0o755 },
      );
      return () => NodeFS.existsSync(ran);
    };

    it.effect("a hook that appears after the push starts does not run", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        const lateHookRan = addsHookDuringPush(repo);
        // No hook to run, so no approval is needed.
        yield* repo.create({ approvedDigest: null });
        expect(yield* repo.pushed).toBe(true);
        expect(
          NodeFS.existsSync(NodePath.join(repo.repoDir, ".husky", "reference-transaction")),
        ).toBe(true);
        expect(lateHookRan()).toBe(false);
      }),
    );

    it.effect("the same late hook runs for a caller that needs no approval", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        const lateHookRan = addsHookDuringPush(repo);
        yield* repo.create();
        expect(lateHookRan()).toBe(true);
      }),
    );
  });

  it.effect("reads a pull request again when this checkout pushed past its cached head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "team/fork", forkDir]);
      // The service's cache: a read is held until the pull request is invalidated.
      let hostHead = "";
      let held: PullRequestDetail | undefined;
      let hostReads = 0;
      const { manager } = yield* makeManager({
        pullRequests: {
          detail: () =>
            Effect.map(Clock.currentTimeMillis, (observedAt) => {
              if (held === undefined) {
                hostReads += 1;
                held = {
                  state: "open",
                  headBranch: "feature",
                  headSha: hostHead,
                  observedAt,
                } as unknown as PullRequestDetail;
              }
              return held;
            }),
          invalidate: () => Effect.sync(() => void (held = undefined)),
        },
      });
      const readHead = TestClock.adjust("1 second").pipe(
        Effect.andThen(
          manager.pullRequestDetail({
            cwd: repoDir,
            reference: { projectId: ProjectId.make("project"), repository: "acme/app", number: 1 },
          }),
        ),
        Effect.map((detail) => detail.headSha),
      );
      const head = runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
        Effect.map((result) => result.stdout.trim()),
      );
      const first = yield* head;
      hostHead = first;
      // A ref below the branch's name is not the branch.
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/below"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "next"]);
      expect(yield* readHead).toBe(first);
      expect(yield* readHead).toBe(first);

      yield* runGit(repoDir, ["checkout", "-b", "feature", first]);
      yield* runGit(repoDir, ["push", "team/fork", "feature"]);
      expect(yield* readHead).toBe(first);
      expect(hostReads).toBe(1);

      // The agent pushes: the host and the tracking ref move, the cache does not.
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "pushed"]);
      yield* runGit(repoDir, ["push", "team/fork", "feature"]);
      hostHead = yield* head;
      expect(yield* readHead).toBe(hostHead);
      expect(yield* readHead).toBe(hostHead);
      expect(hostReads).toBe(2);

      // Someone else's push that this checkout has not fetched is newer than its view.
      hostHead = "0123456789abcdef0123456789abcdef01234567";
      held = undefined;
      expect(yield* readHead).toBe(hostHead);
      expect(yield* readHead).toBe(hostHead);
      expect(hostReads).toBe(3);
    }),
  );

  it.effect("recovers a duplicate PR for the requested base when forks fill the first page", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(cwd);
      const origin = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "origin", origin]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        cwd,
        "origin",
        "git@github.com:acme/web.git",
        origin,
      );
      const open = {
        number: 101,
        title: "Release",
        url: "https://github.com/acme/web/pull/101",
        headRefName: "main",
        baseRefName: "release",
        headRepositoryOwnerLogin: "acme",
      };
      const { service } = createFakeSourceControlProvider({
        prListByHeadSelector: {
          main: Array.from({ length: 100 }, (_, i) => ({
            ...open,
            number: i + 1,
            headRepositoryOwnerLogin: `fork${i}`,
          })),
          "acme:main": [{ ...open, number: 102, baseRefName: "develop" }, open],
        },
      });
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          isDuplicateChangeRequestError: (error) => error.detail === "Duplicate",
          createChangeRequest: () =>
            Effect.fail(
              new SourceControlProviderError({
                provider: service.kind,
                operation: "createChangeRequest",
                cwd,
                detail: "Duplicate",
              }),
            ),
        },
      });
      expect(
        yield* manager.createPullRequest({
          cwd,
          projectId: ProjectId.make("project-1"),
          title: "Release",
          body: "Body",
          baseBranch: "release",
        }),
      ).toMatchObject({ status: "opened_existing", number: 101, baseBranch: "release" });
    }),
  );

  it.effect(
    "createPullRequest opens a named head branch from the worktree it is checked out in",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const siblingDir = NodePath.join(yield* makeTempDir("t3code-git-manager-sibling-"), "wt");
        yield* runGit(repoDir, ["worktree", "add", "-b", "feature/sibling", siblingDir]);
        NodeFS.writeFileSync(NodePath.join(siblingDir, "first.txt"), "first\n");
        yield* runGit(siblingDir, ["add", "first.txt"]);
        yield* runGit(siblingDir, ["commit", "-m", "First commit"]);
        yield* runGit(repoDir, ["branch", "feature/idle", "feature/sibling"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/thread"]);
        const remoteHead = (branch: string) =>
          runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
            Effect.map((result) => result.stdout.split("\t")[0]),
          );
        const open = (
          { manager }: { readonly manager: GitManager.GitManager["Service"] },
          headBranch: string,
          cwd = repoDir,
        ) =>
          manager.createPullRequest({
            cwd,
            headBranch,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          });

        // A project opened through a symlink to a subdirectory is still this repository.
        NodeFS.mkdirSync(NodePath.join(repoDir, "packages", "app"), { recursive: true });
        const linkedDir = NodePath.join(yield* makeTempDir("t3code-git-manager-link-"), "app");
        NodeFS.symlinkSync(NodePath.join(repoDir, "packages", "app"), linkedDir);
        const sibling = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
        yield* open(sibling, "feature/sibling", linkedDir);
        expect(yield* remoteHead("feature/sibling")).toBe(
          (yield* runGit(siblingDir, ["rev-parse", "HEAD"])).stdout.trim(),
        );
        expect(created(sibling.providerCalls)).toMatchObject([{ headSelector: "feature/sibling" }]);

        // A branch no worktree has checked out is refused, never swapped for the caller's own.
        const refused = yield* makeManager();
        expect((yield* open(refused, "feature/idle").pipe(Effect.flip)).message).toContain(
          "feature/idle is not checked out in any worktree",
        );
        // A branch name that only prefixes another is not that branch.
        expect((yield* open(refused, "feature").pipe(Effect.flip)).message).toContain(
          "no local branch feature.",
        );
        // A worktree moved by hand leaves its old path listed; another repository there is not it.
        NodeFS.renameSync(siblingDir, `${siblingDir}-moved`);
        yield* initRepo(siblingDir);
        yield* runGit(siblingDir, ["checkout", "-b", "feature/sibling"]);
        expect((yield* open(refused, "feature/sibling").pipe(Effect.flip)).message).toContain(
          "is not a worktree of this repository now",
        );
        expect(created(refused.providerCalls)).toEqual([]);
        expect(yield* remoteHead("feature/idle")).toBe("");
        expect(yield* remoteHead("feature/thread")).toBe("");
      }),
  );

  it.effect("createPullRequest pushes the branch before opening its PR", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/unpushed"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "First commit"]);
      const remoteHead = (branch: string) =>
        runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
          Effect.map((result) => result.stdout.split("\t")[0]),
        );
      const localHead = () =>
        runGit(repoDir, ["rev-parse", "HEAD"]).pipe(Effect.map((result) => result.stdout.trim()));

      // A branch without an upstream is published first.
      const unpublished = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      yield* unpublished.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(created(unpublished.providerCalls)).toMatchObject([
        { headSelector: "feature/unpushed" },
      ]);

      // Commits made after publishing are pushed too.
      NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
      yield* runGit(repoDir, ["add", "late.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Late commit"]);
      const ahead = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      yield* ahead.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(created(ahead.providerCalls)).toHaveLength(1);

      // A rejected push fails with git's reason and opens nothing; it never forces.
      const otherDir = yield* makeTempDir("t3code-git-manager-other-");
      yield* runGit(otherDir, ["clone", "--branch", "feature/unpushed", remoteDir, "."]);
      yield* runGit(otherDir, ["config", "user.email", "other@example.com"]);
      yield* runGit(otherDir, ["config", "user.name", "Other"]);
      NodeFS.writeFileSync(NodePath.join(otherDir, "theirs.txt"), "theirs\n");
      yield* runGit(otherDir, ["add", "theirs.txt"]);
      yield* runGit(otherDir, ["commit", "-m", "Their commit"]);
      yield* runGit(otherDir, ["push"]);
      const theirHead = yield* remoteHead("feature/unpushed");
      NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
      yield* runGit(repoDir, ["add", "mine.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "My commit"]);
      const rejected = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      const error = yield* Effect.flip(
        rejected.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        }),
      );
      expect(error.message).toContain("Could not push feature/unpushed");
      expect(error.message).toContain("Pull or rebase, then push again");
      expect(yield* remoteHead("feature/unpushed")).toBe(theirHead);
      expect(created(rejected.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["fetch", "origin"]);
      yield* runGit(repoDir, ["reset", "--hard", "origin/feature/unpushed"]);

      // A publish whose upstream cannot be recorded says so instead of claiming nothing was pushed.
      yield* runGit(repoDir, ["checkout", "-b", "feature/locked"]);
      const lockPath = NodePath.join(repoDir, ".git", "config.lock");
      NodeFS.writeFileSync(lockPath, "");
      const locked = yield* makeManager({
        providerScenario: { prListSequence: [[], []] },
        configLockRetryTimes: 0,
      });
      // No retries: the upstream write gives up as soon as it finds the lock.
      const lockedError = yield* Effect.flip(
        locked.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        }),
      );
      NodeFS.rmSync(lockPath);
      expect(lockedError).toMatchObject({
        _tag: "GitPullRequestNotOpenedError",
        push: "pushed",
        cause: { message: expect.stringContaining("could not record it as the branch's upstream") },
      });
      expect(yield* remoteHead("feature/locked")).toBe(yield* localHead());
      expect(created(locked.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["checkout", "feature/unpushed"]);

      const open = {
        number: 7,
        title: "Feature",
        url: "https://github.com/pingdotgg/codething-mvp/pull/7",
        baseRefName: "main",
        headRefName: "feature/unpushed",
      };
      // Pushing into an open PR returns it, and status no longer reports the pushed commit.
      NodeFS.writeFileSync(NodePath.join(repoDir, "into-open.txt"), "into open\n");
      yield* runGit(repoDir, ["add", "into-open.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Into open PR"]);
      const existing = yield* makeManager({
        providerScenario: { prListSequence: [[open], [open], [open], [open]] },
      });
      expect((yield* fullStatus(existing.manager, { cwd: repoDir })).aheadCount).toBe(1);
      const found = yield* existing.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(found).toMatchObject({ status: "opened_existing", number: 7 });
      expect((yield* fullStatus(existing.manager, { cwd: repoDir })).aheadCount).toBe(0);

      // A retry after a failed draft finds the open PR and still drafts it.
      const actions: Array<PullRequestActionInput> = [];
      const retried = yield* makeManager({
        providerScenario: { prListSequence: [[open]] },
        pullRequests: {
          summary: () => Effect.succeed({ isDraft: false } as never),
          runAction: (action) => Effect.sync(() => void actions.push(action)),
        },
      });
      yield* retried.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(actions).toMatchObject([
        { repository: "pingdotgg/codething-mvp", number: 7, action: "draft" },
      ]);

      // An open PR into another base is not the one asked for: a new PR opens, the old is untouched.
      // A host without its own probe reads one PR by default, which could hide the match.
      const intoDevelop = {
        ...open,
        number: 8,
        url: "https://github.com/pingdotgg/codething-mvp/pull/8",
        baseRefName: "develop",
      };
      const otherBaseActions: Array<PullRequestActionInput> = [];
      const otherBase = yield* makeManager({
        providerScenario: { prListSequence: [[open], [open, intoDevelop]], headBranchProbe: null },
        pullRequests: {
          summary: () => Effect.succeed({ isDraft: false } as never),
          runAction: (action) => Effect.sync(() => void otherBaseActions.push(action)),
        },
      });
      expect(
        yield* otherBase.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          baseBranch: "develop",
          draft: true,
        }),
      ).toMatchObject({ status: "created", number: 8, baseBranch: "develop" });
      expect(created(otherBase.providerCalls)).toMatchObject([{ baseRefName: "develop" }]);
      expect(otherBase.providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "feature/unpushed",
        state: "open",
        limit: 20,
      });
      expect(otherBaseActions).toEqual([]);

      const complete = { ...intoDevelop, headSha: yield* localHead() };
      const { service: listing, calls } = createFakeSourceControlProvider({
        createdPullRequest: complete,
        prListOtherwise: [open],
      });
      let refusal: string | undefined;
      const direct = yield* makeManager({
        sourceControlProvider: {
          ...listing,
          isDuplicateChangeRequestError: (error) => error.detail === "Duplicate",
          createChangeRequest: (input) =>
            listing.createChangeRequest(input).pipe(
              Effect.filterOrFail(
                () => refusal === undefined,
                () =>
                  new SourceControlProviderError({
                    provider: listing.kind,
                    operation: "createChangeRequest",
                    cwd: repoDir,
                    detail: refusal!,
                  }),
              ),
            ),
        },
      });
      const createInto = (baseBranch?: string) =>
        direct.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Requested title",
          body: "Body",
          ...(baseBranch === undefined ? {} : { baseBranch }),
        });
      expect(yield* createInto("develop")).toMatchObject({
        status: "created",
        number: 8,
        title: complete.title,
        headSha: complete.headSha,
      });
      expect(calls.map((call) => call.operation)).toEqual(["createChangeRequest"]);
      refusal = "Duplicate";
      calls.length = 0;
      expect(yield* createInto("main")).toMatchObject({ status: "opened_existing", number: 7 });
      expect(calls.map((call) => call.operation)).toEqual([
        "createChangeRequest",
        "listChangeRequests",
      ]);
      expect(yield* Effect.flip(createInto("develop"))).toMatchObject({
        cause: { operation: "createChangeRequest", detail: "Duplicate" },
      });
      refusal = "Rate limited";
      calls.length = 0;
      expect(yield* Effect.flip(createInto("main"))).toMatchObject({
        cause: { operation: "createChangeRequest", detail: "Rate limited" },
      });
      expect(calls.map((call) => call.operation)).toEqual(["createChangeRequest"]);
      calls.length = 0;
      expect(yield* createInto()).toMatchObject({ status: "opened_existing", number: 7 });
      expect(created(calls)).toEqual([]);

      const partial = yield* makeManager({
        providerScenario: {
          createdPullRequest: { number: 8, url: complete.url },
          failListingAfterCreate: true,
        },
      });
      expect(
        yield* partial.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          baseBranch: "develop",
        }),
      ).toMatchObject({ status: "created", number: 8, url: complete.url, headSha: null });

      const unlisted = yield* makeManager({
        providerScenario: { prListSequence: [[], []], createsDraftChangeRequests: false },
      });
      const notListed = yield* unlisted.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(notListed).toMatchObject({
        status: "created",
        notDrafted: expect.stringContaining("does not list it yet"),
      });
      expect(created(unlisted.providerCalls)).toHaveLength(1);

      // A new PR asked for as a draft is opened as one, never ready first.
      const newActions: Array<PullRequestActionInput> = [];
      const fresh = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]] },
        pullRequests: {
          summary: () => Effect.succeed({ isDraft: false } as never),
          runAction: (action) => Effect.sync(() => void newActions.push(action)),
        },
      });
      yield* fresh.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(
        fresh.providerCalls.flatMap((call) =>
          call.operation === "createChangeRequest" ? [call.draft] : [],
        ),
      ).toEqual([true]);
      expect(newActions).toEqual([]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Rate limited"]);
      const limited = yield* makeManager({ providerScenario: { failWith: "Rate limited" } });
      const createLimited = Effect.flip(
        limited.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        }),
      );
      expect(yield* createLimited).toMatchObject({
        _tag: "GitPullRequestNotOpenedError",
        push: "pushed",
        pushedTo: "origin/feature/unpushed",
        cause: { operation: "listChangeRequests" },
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(yield* createLimited).toMatchObject({ push: "not_needed" });

      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/unpushed",
        "HEAD:README.md",
      ]);
      expect(yield* createLimited).toMatchObject({
        _tag: "GitCommandError",
        detail: "Could not compare feature/unpushed with origin/feature/unpushed.",
      });
    }),
  );

  it.effect("createPullRequest refuses a private PR before anything is pushed", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "sec/fix"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fix.txt"), "fix\n");
      yield* runGit(repoDir, ["add", "fix.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fix"]);
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListSequence: [[]] },
      });

      const refused = yield* Effect.flip(
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Fix",
          body: "Body",
          private: true,
        }),
      );
      expect(refused.message).toContain("has no private pull requests");
      expect(refused.message).toContain("Nothing was pushed");
      const heads = yield* runGit(repoDir, ["ls-remote", "--heads", "origin"]);
      expect(heads.stdout.trim().split("\n")).toEqual([
        expect.stringMatching(/\trefs\/heads\/main$/),
      ]);
      expect(created(providerCalls)).toEqual([]);
      expect(
        (yield* runGit(repoDir, ["config", "--get-regexp", "^branch\\.sec/fix\\."], true)).stdout,
      ).not.toContain("pushremote");
    }),
  );

  it.effect("createPullRequest pushes to the push remote and never to the base branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      const readOrigin = (branch: string) =>
        runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
          Effect.map((result) => result.stdout),
        );
      const commit = (file: string) =>
        Effect.gen(function* () {
          NodeFS.writeFileSync(NodePath.join(repoDir, file), `${file}\n`);
          yield* runGit(repoDir, ["add", file]);
          yield* runGit(repoDir, ["commit", "-m", file]);
        });
      const createPr = (manager: GitManager.GitManager["Service"]) =>
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        });

      // Commits on the base branch are never pushed to it.
      yield* commit("on-main.txt");
      const originMain = yield* readOrigin("main");
      const onBase = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
      const error = yield* Effect.flip(createPr(onBase.manager));
      expect(error.message).toContain("main is the base branch");
      expect(yield* readOrigin("main")).toBe(originMain);
      expect(created(onBase.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["reset", "--hard", "origin/main"]);

      // A push to a separate push remote leaves the upstream behind, and still opens the PR.
      yield* runGit(repoDir, ["checkout", "-b", "topic"]);
      yield* commit("topic.txt");
      yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
      yield* commit("late.txt");
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:octocat/codething-mvp.git",
        forkDir,
      );
      yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);
      const viaFork = yield* makeManager();
      const result = yield* createPr(viaFork.manager);
      expect(result.status).toBe("created");
      expect(
        yield* runGit(forkDir, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
      ).toMatchObject({ stdout: "late.txt\n" });
      expect(created(viaFork.providerCalls)).toEqual([
        { baseRefName: "main", headSelector: "octocat:topic" },
      ]);
    }),
  );
});
