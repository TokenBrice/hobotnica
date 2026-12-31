import { assert, it } from "@effect/vitest";
import {
  EventId,
  type TaskFolder,
  type WorktreeCleanupState,
  TaskFolderError,
  ThreadId,
} from "@hobotnica/contracts";
import { copyTemplateGitRepo } from "@hobotnica/provider-testing/templateGitRepo";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { withWorkspaceLease, withTurnStartReservation } from "./workspaceLease.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import { WorktreeRecreateError } from "./restoreMissingWorktree.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "./TaskFolders.testkit.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

const threadId = ThreadId.make("thread:task-folders");

const layerFor = (
  state: TaskFoldersTestState,
  options?: Parameters<typeof layerTaskFoldersWithGit>[1],
) => layerTaskFoldersWithGit(state, options).pipe(Layer.provideMerge(testDependencies));

const testDependencies = GitVcsDriver.layer.pipe(
  Layer.provideMerge(configTest("hobotnica-task-folders-")),
  Layer.provideMerge(layerNodePlatform),
);

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "hobotnica-task-folders-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git
      .execute({ operation: "task-folders-test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const repository = Effect.fnUntraced(function* (relative: string) {
    const folder = path.join(tmp, relative);
    yield* copyTemplateGitRepo(folder, {
      branch: "main",
      userName: "Task folders",
      userEmail: "task-folders@example.test",
      commitMessage: "initial",
      files: { "README.md": `${relative}\n` },
    });
    return folder;
  });
  const isLink = (target: string) =>
    fileSystem.readLink(target).pipe(Effect.option, Effect.map(Option.isSome));
  const worktreeCount = (folder: string) =>
    run(folder, "worktree", "list", "--porcelain").pipe(
      Effect.map((listed) => listed.split("\n").filter((line) => line.startsWith("worktree "))),
      Effect.map((worktrees) => worktrees.length),
    );
  return { fileSystem, path, tmp, run, repository, isLink, worktreeCount };
});

const create = Effect.fnUntraced(function* (branch: string) {
  const taskFolders = yield* TaskFolders.TaskFolders;
  const plan = yield* taskFolders.plan({ projectId, forceTaskFolder: true });
  assert.isNotNull(plan);
  return yield* taskFolders.create({
    plan: plan!,
    branch,
    projectStart: { refName: "main", baseRefName: "main" },
  });
});

/**
 * Records a worktree of `repository` inside the task folder, on `branch`, the way multi-repository
 * creation did before it was removed, so removal and cleanup are proven on folders recorded then.
 */
const seedLegacyRepository = Effect.fnUntraced(function* (
  taskFolder: TaskFolder,
  repository: string,
  branch: string,
) {
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const run = (...args: ReadonlyArray<string>) =>
    git
      .execute({ operation: "task-folders-test", cwd: repository, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const store = yield* TaskFolderStore.TaskFolderStore;
  const worktreePath = path.join(taskFolder.root, path.relative(taskFolder.anchor, repository));
  yield* run("worktree", "add", "-q", "-b", branch, worktreePath, "main");
  const oid = yield* run("rev-parse", branch);
  const stored = (yield* store.findContaining(taskFolder.root))!;
  yield* store.put({
    ...stored,
    repositories: [
      ...stored.repositories,
      { repositoryPath: repository, worktreePath, name: path.basename(repository) },
    ],
    tracked: {
      ...stored.tracked,
      [repository]: { integrationRef: "refs/heads/main", createdBranch: { name: branch, oid } },
    },
  });
  return worktreePath;
});

const withState = <A, E>(
  test: (
    state: TaskFoldersTestState,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>> | Scope.Scope>,
  options?: Parameters<typeof layerTaskFoldersWithGit>[1],
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", thread: null };
  return test(state).pipe(Effect.provide(layerFor(state, options)), Effect.scoped);
};

it.live(
  "reuses the claimed branch and checkout on replay, and preserves a conflicting checkout",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const project = yield* repository("project");
        state.workspaceRoot = project;
        const folders = yield* TaskFolders.TaskFolders;
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        const branch = "hbt/child/fix-example";
        const pinnedCommit = yield* run(project, "rev-parse", "HEAD");
        const input = {
          plan,
          branch,
          reservationPath: path.join(tmp, "reserved-child"),
          projectStart: { refName: pinnedCommit, baseRefName: "main", pinnedCommit },
        };
        const first = yield* folders.create(input);
        assert.equal(first.branch, branch);
        assert.isTrue(first.createdWorktree);
        const edited = path.join(first.taskFolder.projectPath, "README.md");
        yield* fileSystem.writeFileString(edited, "before replay");
        const second = yield* folders.create(input);
        assert.equal(yield* fileSystem.readFileString(edited), "before replay");
        assert.equal(second.branch, first.branch);
        assert.isFalse(second.createdWorktree);
        assert.deepEqual(second.taskFolder, first.taskFolder);
        assert.equal(yield* worktreeCount(project), 2);

        const foreignPath = path.join(tmp, "foreign-child");
        yield* run(project, "worktree", "add", "-b", "foreign", foreignPath);
        yield* folders.create({ ...input, reservationPath: foreignPath }).pipe(Effect.flip);
        assert.equal(yield* run(foreignPath, "branch", "--show-current"), "foreign");
        assert.equal(yield* worktreeCount(project), 3);
      }),
    ),
);

it.live.each([
  "empty directory",
  "recorded reservation",
  "reserved branch",
  "foreign checkout",
] as const)("replays a reservation interrupted at %s", (scenario) =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const project = yield* repository("project");
      state.workspaceRoot = project;
      const folders = yield* TaskFolders.TaskFolders;
      const store = yield* TaskFolderStore.TaskFolderStore;
      const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
      const branch = "hbt/child/reserved";
      const root = path.join(tmp, "reserved-child");
      const projectPath = path.join(root, path.relative(plan.anchor, project));
      const commit = yield* run(project, "rev-parse", "HEAD");
      const input = {
        plan,
        branch,
        reservationPath: root,
        projectStart: { refName: commit, baseRefName: "main", pinnedCommit: commit },
      };
      if (scenario === "empty directory") {
        yield* fileSystem.makeDirectory(root);
        assert.isNull(yield* store.findContaining(root));
      } else {
        yield* store.put({
          root,
          projectId,
          projectRoot: project,
          anchor: plan.anchor,
          projectPath,
          projectIsWorktree: true,
          repositories: [],
          reservedBranch: branch,
        });
        if (scenario === "reserved branch") yield* run(project, "branch", branch, commit);
        if (scenario === "foreign checkout") {
          const foreign = path.join(tmp, "foreign");
          yield* run(project, "worktree", "add", "-b", branch, foreign, commit);
          yield* folders.create(input).pipe(Effect.flip);
          assert.equal(yield* run(foreign, "branch", "--show-current"), branch);
          assert.equal(yield* worktreeCount(project), 2);
          return;
        }
      }
      const result = yield* folders.create(input);
      assert.equal(result.branch, branch);
      assert.equal(result.taskFolder.projectPath, projectPath);
      assert.isTrue(result.createdWorktree);
      assert.equal(result.createdBranchIn.has(project), scenario !== "reserved branch");
      assert.equal(yield* run(projectPath, "rev-parse", "HEAD"), commit);
      assert.equal(yield* run(projectPath, "branch", "--show-current"), branch);
      assert.equal(yield* worktreeCount(project), 2);
    }),
  ),
);

it.live("replays a reserved checkout when the project starts inside a Git repository", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, fileSystem, repository, worktreeCount } = yield* fixture;
      const root = yield* repository("nested-project");
      const source = path.join(root, "src");
      yield* fileSystem.makeDirectory(source);
      state.workspaceRoot = source;
      const folders = yield* TaskFolders.TaskFolders;
      const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
      const commit = yield* run(root, "rev-parse", "HEAD");
      const input = {
        plan,
        branch: "hbt/child/nested-project",
        reservationPath: path.join(tmp, "nested-child"),
        projectStart: { refName: commit, baseRefName: "main", pinnedCommit: commit },
      };
      const first = yield* folders.create(input);
      assert.deepEqual((yield* folders.create(input)).taskFolder, first.taskFolder);
      assert.equal(yield* worktreeCount(root), 2);
    }),
  ),
);

it.live("gives two creations on one branch a folder each", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, repository } = yield* fixture;
      state.workspaceRoot = yield* repository("shop");

      // Git gives the branch to one of them; the other's rollback must leave that one's folder.
      const exits = yield* Effect.all(
        [Effect.exit(create("feature")), Effect.exit(create("feature"))],
        { concurrency: 2 },
      );

      const created = exits.flatMap((exit) =>
        Exit.isSuccess(exit) ? [exit.value.taskFolder] : [],
      );
      assert.isAtLeast(created.length, 1);
      assert.equal(new Set(created.map((taskFolder) => taskFolder.root)).size, created.length);
      for (const taskFolder of created) {
        assert.isTrue(yield* fileSystem.exists(path.join(taskFolder.projectPath, "README.md")));
      }
    }),
  ),
);

it.effect.each(["branch collision", "failed hook", "failed hook that moved the branch"])(
  "rolls back a %s without pruning a sibling being created",
  (scenario) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, run, repository, worktreeCount } = yield* fixture;
        const project = yield* repository("shop");
        state.workspaceRoot = project;
        if (scenario === "branch collision") {
          yield* run(project, "branch", "feature");
        } else {
          const hook = path.join(project, ".git/hooks/post-checkout");
          const commit = scenario === "failed hook" ? "" : "git commit --allow-empty -m advanced\n";
          yield* fileSystem.writeFileString(hook, `#!/bin/sh\n${commit}exit 1\n`);
          yield* fileSystem.chmod(hook, 0o755);
        }
        // Git creates the admin directory before it writes its lock or gitdir.
        const sibling = path.join(project, ".git/worktrees/unfinished");
        yield* fileSystem.makeDirectory(sibling, { recursive: true });
        yield* create("feature").pipe(Effect.flip);
        assert.isTrue(yield* fileSystem.exists(sibling));
        assert.equal(yield* worktreeCount(project), 1);
        assert.deepEqual(yield* (yield* TaskFolderStore.TaskFolderStore).list, []);
        if (scenario === "failed hook that moved the branch") {
          assert.equal(yield* run(project, "log", "-1", "--format=%s", "feature"), "advanced");
        } else {
          assert.equal(
            yield* run(project, "branch", "--list", "feature"),
            scenario === "branch collision" ? "feature" : "",
          );
        }
      }),
    ),
);

it.effect.each([
  "branch collision",
  "replacement reservation",
  "path collision",
  "same-branch checkout",
])("leaves a competing dirty checkout unclaimed after a %s", (scenario) => {
  let afterMkdir = (_target: string): Effect.Effect<void> => Effect.void;
  return withState(
    (state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const project = yield* repository("shop");
        state.workspaceRoot = project;
        const folders = yield* TaskFolders.TaskFolders;
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        const root = path.join(tmp, "reserved-child");
        const edited = path.join(root, "README.md");
        const competingBranch = scenario === "path collision" ? "other" : "feature";
        const add =
          scenario === "same-branch checkout"
            ? run(project, "worktree", "add", root, competingBranch)
            : run(project, "worktree", "add", "-b", competingBranch, root);
        const compete = add.pipe(
          Effect.andThen(fileSystem.writeFileString(edited, "uncommitted")),
          Effect.orDie,
        );
        const beforeBranch =
          scenario === "branch collision" || scenario === "replacement reservation";
        if (scenario === "replacement reservation") {
          const store = yield* TaskFolderStore.TaskFolderStore;
          const replace = store.findContaining(root).pipe(
            Effect.flatMap((record) => store.put(record!)),
            Effect.andThen(compete),
            Effect.orDie,
          );
          afterMkdir = (target) => (target === root ? replace : Effect.void);
        } else if (beforeBranch) {
          afterMkdir = (target) => (target === root ? compete : Effect.void);
        }
        let claimed = false;
        yield* folders
          .create({
            plan,
            branch: "feature",
            reservationPath: root,
            projectStart: { refName: "main", baseRefName: "main" },
            projectProgress: {
              onBranchCreated: () => (beforeBranch ? Effect.void : compete),
            },
            onClaimed: () =>
              Effect.sync(() => {
                claimed = true;
              }),
          })
          .pipe(Effect.flip);

        if (claimed) yield* folders.remove({ root, force: true, forget: true });
        assert.isTrue(yield* fileSystem.exists(edited));
        assert.equal(yield* fileSystem.readFileString(edited), "uncommitted");
        assert.equal(yield* run(root, "branch", "--show-current"), competingBranch);
        assert.equal(yield* worktreeCount(project), 2);
        assert.isFalse(claimed);
        if (scenario === "replacement reservation") assert.isNotNull(yield* folders.find(root));
        else assert.isNull(yield* folders.find(root));
      }),
    {
      fileSystem: (fs) =>
        FileSystem.FileSystem.of({
          ...fs,
          makeDirectory: (target, options) =>
            fs.makeDirectory(target, options).pipe(Effect.tap(() => afterMkdir(target))),
        }),
    },
  );
});

it.effect("removes a missing checkout by path and respects its lock and other registrations", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, run, repository, worktreeCount } = yield* fixture;
      const project = yield* repository("shop");
      state.workspaceRoot = project;
      const folders = yield* TaskFolders.TaskFolders;
      const { taskFolder, createdBranchIn } = yield* create("feature");
      const sibling = yield* create("sibling");
      yield* run(project, "worktree", "lock", "--reason", "keep offline", taskFolder.projectPath);
      yield* fileSystem.remove(taskFolder.projectPath, { recursive: true });
      yield* fileSystem.remove(sibling.taskFolder.projectPath, { recursive: true });
      const remove = folders.remove({
        root: taskFolder.root,
        force: true,
        forget: true,
        deleteBranch: "feature",
        deleteBranchIn: createdBranchIn,
      });
      assert.equal((yield* remove).kept[0]?.path, taskFolder.projectPath);
      assert.include(yield* run(project, "worktree", "list", "--porcelain"), "locked keep offline");
      yield* run(project, "worktree", "unlock", taskFolder.projectPath);
      assert.deepEqual(yield* remove, { removed: [], kept: [] });
      assert.isNull(yield* folders.find(taskFolder.root));
      assert.equal(yield* worktreeCount(project), 2);
      assert.include(
        yield* run(project, "worktree", "list", "--porcelain"),
        sibling.taskFolder.projectPath,
      );
      assert.equal(yield* run(project, "branch", "--list", "feature"), "");
    }),
  ),
);

it.effect.each(["missing", "a plain directory"])(
  "forgets a missing legacy checkout whose source is %s",
  (source) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, repository, worktreeCount } = yield* fixture;
        const folders = yield* TaskFolders.TaskFolders;
        const shop = yield* repository("shop");
        const api = yield* repository("shop/api");
        state.workspaceRoot = shop;
        const { taskFolder } = yield* create("feature");
        const checkout = yield* seedLegacyRepository(taskFolder, api, "feature");
        yield* fileSystem.remove(checkout, { recursive: true });
        yield* fileSystem.remove(api, { recursive: true });
        if (source === "a plain directory") yield* fileSystem.makeDirectory(api);

        const { root } = taskFolder;
        assert.deepEqual(yield* folders.remove({ root, force: false, forget: true }), {
          removed: [root],
          kept: [],
        });
        assert.isNull(yield* folders.find(root));
        assert.equal(yield* worktreeCount(shop), 1);
      }),
    ),
);

it.live("keeps a legacy repository worktree git will not remove and removes the rest", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, repository, worktreeCount } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = yield* repository("shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      state.workspaceRoot = shop;
      const { taskFolder } = yield* create("feature");
      const root = taskFolder.root;
      yield* seedLegacyRepository(taskFolder, api, "feature");
      yield* seedLegacyRepository(taskFolder, web, "feature");
      yield* fileSystem.writeFileString(path.join(root, "api", "README.md"), "uncommitted\n");

      const first = yield* taskFolders.remove({
        root,
        force: false,
        forget: true,
      });

      assert.deepEqual(first.removed, [path.join(root, "web")]);
      // The project's own worktree holds the kept one, so it stays too.
      assert.deepEqual(
        first.kept.map((entry) => entry.path),
        [path.join(root, "api"), root],
      );
      assert.equal(
        yield* fileSystem.readFileString(path.join(root, "api", "README.md")),
        "uncommitted\n",
      );
      assert.equal(yield* worktreeCount(web), 1);
      // The record now lists only what is still on disk.
      assert.deepEqual(
        (yield* taskFolders.find(root))?.repositories.map((entry) => entry.repositoryPath),
        [api],
      );

      const second = yield* taskFolders.remove({
        root,
        force: true,
        forget: true,
      });

      assert.deepEqual(second.kept, []);
      assert.isFalse(yield* fileSystem.exists(root));
      assert.isNull(yield* taskFolders.find(root));
      assert.equal(yield* worktreeCount(api), 1);
      assert.equal(yield* worktreeCount(shop), 1);
    }),
  ),
);

it.live(
  "refuses to restore a legacy folder that linked a plain project folder once it is gone",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, repository, run } = yield* fixture;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;
        const project = yield* repository("plain");
        state.workspaceRoot = project;
        const { taskFolder } = yield* create("legacy-links");
        const { projectPath, root } = taskFolder;
        // Lay the folder out the way a plain project folder was linked before the removal.
        yield* run(project, "worktree", "remove", "--force", projectPath);
        yield* fileSystem.makeDirectory(projectPath, { recursive: true });
        yield* fileSystem.symlink(
          path.join(project, "README.md"),
          path.join(projectPath, "README.md"),
        );
        const stored = (yield* store.findContaining(root))!;
        yield* store.put({ ...stored, projectIsWorktree: false });
        const legacy = (yield* taskFolders.find(root))!;
        assert.isFalse(legacy.projectIsWorktree);
        const noRecreate = () => Effect.die("A linked folder is never recreated.");

        yield* taskFolders.restore({ taskFolder: legacy, recreate: noRecreate });

        const result = yield* taskFolders.remove({ root, force: false, forget: false });
        assert.include(result.removed, projectPath);
        assert.isFalse(yield* fileSystem.exists(projectPath));
        assert.isNotNull(yield* taskFolders.find(root));
        const refused = yield* Effect.flip(
          taskFolders.restore({ taskFolder: legacy, recreate: noRecreate }),
        );
        assert.instanceOf(refused, TaskFolderError);
        assert.include(refused.message, "Start a new thread");
        // Turn start reports the refusal through the thread's recreate error.
        const reported = new WorktreeRecreateError({
          worktreePath: projectPath,
          branch: "legacy-links",
          cause: refused,
        });
        assert.include(reported.message, "Start a new thread to keep working.");

        yield* taskFolders.remove({ root, force: true, forget: true });
        assert.isNull(yield* taskFolders.find(root));
      }),
    ),
);

it.effect.each([false, true])(
  "proves each checkout before merged removal (legacy tracked repository: %s)",
  (multi) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, repository, run } = yield* fixture;
        const folders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;
        const project = yield* repository("project");
        const trackedRepo = multi ? yield* repository("project/services/tracked") : null;
        state.workspaceRoot = project;
        const { taskFolder } = yield* create("merged");
        const worktreePath = taskFolder.projectPath;
        const legacyWorktree =
          trackedRepo === null
            ? undefined
            : yield* seedLegacyRepository(taskFolder, trackedRepo, "merged");
        state.thread = { worktreePath, branch: "merged" };
        const recorded = yield* store.findContaining(worktreePath);
        assert.equal(recorded?.primary?.createdBranch?.name, "merged");
        assert.equal(recorded?.primary?.integrationRef, "refs/heads/main");
        if (trackedRepo !== null)
          assert.equal(recorded?.tracked?.[trackedRepo]?.createdBranch?.name, "merged");
        const target = legacyWorktree ?? worktreePath;
        const dirty = path.join(target, "node_modules");
        yield* fileSystem.makeDirectory(dirty);
        if (multi) {
          yield* fileSystem.writeFileString(path.join(dirty, "keep-me"), "untracked");
          yield* fileSystem.writeFileString(path.join(project, ".git/info/exclude"), "services/\n");
        } else {
          // These paths exceed the 1 MB output limit, so the first record has to refuse.
          const modules = path.join(dirty, ...Array<string>(8).fill("m".repeat(180)));
          yield* fileSystem.makeDirectory(modules, { recursive: true });
          yield* Effect.forEach(
            Array.from({ length: 750 }, (_, i) => i),
            (i) => fileSystem.writeFileString(path.join(modules, String(i)), ""),
            { concurrency: 16, discard: true },
          );
        }
        let fenced = false;
        const record = (worktreeCleanupState: WorktreeCleanupState) =>
          Effect.sync(() => {
            fenced = true;
            state.thread = { ...state.thread!, worktreeCleanupState };
          });
        const cleanup = () =>
          folders.cleanupMerged({
            threadId,
            projectId,
            worktreePath,
            branch: "merged",
            deleteBranch: true,
            authorize: Effect.void,
            checkSharer: () => Effect.void,
            record,
            ...(state.thread?.worktreeCleanupState === undefined
              ? {}
              : { previous: state.thread.worktreeCleanupState }),
          });
        assert.equal(
          (yield* withWorkspaceLease(worktreePath, cleanup())).checkouts[0]?.reason,
          "busy",
        );
        assert.equal(
          (yield* withTurnStartReservation(fileSystem, path, path.dirname(worktreePath), cleanup()))
            .checkouts[0]?.reason,
          "busy",
        );
        if (multi) {
          assert.equal((yield* withWorkspaceLease(target, cleanup())).checkouts[0]?.reason, "busy");
          assert.isTrue(yield* fileSystem.exists(worktreePath));
          assert.isTrue(yield* fileSystem.exists(target));
        }
        if (!multi) yield* fileSystem.writeFileString(path.join(project, ".git/info/exclude"), "");
        const refused = yield* cleanup();
        assert.isTrue(refused.checkouts.every(({ status }) => status === "kept"));
        assert.equal(
          refused.checkouts[0]?.reason,
          `The checkout has local or untracked files: ${target}`,
        );
        assert.isFalse(fenced);
        assert.isTrue(yield* fileSystem.exists(worktreePath));
        yield* fileSystem.remove(dirty, { recursive: true });
        const gitDir = yield* run(target, "rev-parse", "--absolute-git-dir");
        const rerere = path.join(gitDir, "MERGE_RR");
        yield* fileSystem.writeFileString(rerere, "pending resolution");
        assert.include((yield* cleanup()).checkouts[0]?.reason ?? "", "Git operation");
        yield* fileSystem.writeFileString(rerere, "");
        const mergeHead = path.join(gitDir, "MERGE_HEAD");
        yield* fileSystem.writeFileString(mergeHead, yield* run(target, "rev-parse", "HEAD"));
        assert.include((yield* cleanup()).checkouts[0]?.reason ?? "", "Git operation");
        assert.isFalse(fenced);
        yield* fileSystem.remove(mergeHead);
        yield* run(target, "update-index", "--assume-unchanged", "README.md");
        assert.include((yield* cleanup()).checkouts[0]?.reason ?? "", "hidden index");
        yield* run(target, "update-index", "--no-assume-unchanged", "README.md");
        const removed = yield* cleanup();
        assert.lengthOf(removed.checkouts, multi ? 2 : 1);
        assert.deepEqual(
          removed.checkouts.map(({ status }) => status),
          multi ? ["removed", "removed"] : ["removed"],
          JSON.stringify(removed),
        );
        assert.isTrue(
          removed.branches.every(({ status }) => status === "removed"),
          JSON.stringify(removed),
        );
        assert.isFalse(yield* fileSystem.exists(worktreePath));
        assert.equal(yield* run(project, "branch", "--list", "merged"), "");
        assert.isNull(yield* store.findContaining(worktreePath));
        assert.equal(state.thread?.worktreeCleanupState?.status, "completed");
        assert.equal((yield* cleanup()).checkouts[0]?.status, "already_removed");
      }),
    ),
);

it.effect(
  "retains legacy branches and reports a compare-and-delete failure after checkout removal",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, repository, run } = yield* fixture;
        const folders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;
        const sql = yield* SqlClient.SqlClient;
        const project = yield* repository("project");
        state.workspaceRoot = project;
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        for (const branch of ["legacy", "moved"]) {
          const { taskFolder } = yield* folders.create({
            plan,
            branch,
            projectStart: { refName: "main", baseRefName: "main" },
          });
          state.thread = { worktreePath: taskFolder.projectPath, branch };
          if (branch === "legacy") {
            yield* sql`UPDATE task_folders SET repositories_json = '[]' WHERE root = ${taskFolder.root}`;
            const legacy = yield* store.findContaining(taskFolder.root);
            assert.deepEqual(legacy?.repositories, []);
            assert.isUndefined(legacy?.primary);
          }
          const oldHead = yield* run(project, "rev-parse", branch);
          yield* run(project, "commit", "--allow-empty", "-m", "advance integration");
          const newHead = yield* run(project, "rev-parse", "main");
          let moved = false;
          const result = yield* folders.cleanupMerged({
            threadId,
            projectId,
            worktreePath: taskFolder.projectPath,
            branch,
            deleteBranch: true,
            authorize: Effect.void,
            checkSharer: () => Effect.void,
            record: Effect.fnUntraced(function* (worktreeCleanupState) {
              state.thread = { ...state.thread!, worktreeCleanupState };
              if (
                branch === "moved" &&
                !moved &&
                worktreeCleanupState.checkouts.some(({ status }) => status === "removed")
              ) {
                moved = true;
                yield* run(project, "update-ref", `refs/heads/${branch}`, newHead, oldHead).pipe(
                  Effect.orDie,
                );
              }
            }),
          });
          assert.equal(result.checkouts[0]?.status, "removed", JSON.stringify(result));
          assert.equal(result.branches[0]?.status, "kept", JSON.stringify(result));
          assert.include(
            result.branches[0]?.reason ?? "",
            branch === "legacy" ? "No branch creation proof" : "update-ref",
          );
          assert.equal(
            yield* run(project, "rev-parse", branch),
            branch === "legacy" ? oldHead : newHead,
          );
          assert.isFalse(yield* fileSystem.exists(taskFolder.projectPath));
        }
      }),
    ),
);

it.effect.each([
  "bounded parallel scan",
  "unreadable cwd",
  "stat permission denied",
  "still in the workspace",
  "inside node_modules",
  "listing denied",
  "stat unknown",
  "readlink busy",
  "another UID",
  "vanished",
  "non-Linux",
  "stat not found",
  "readlink not found",
] as const)("verifies process quiescence before removal (%s)", (scenario) => {
  let cwdOverride: string | null = null;
  let active = 0;
  let peak = 0;
  let probes = 0;
  return withState(
    (state) =>
      Effect.gen(function* () {
        const { fileSystem, repository } = yield* fixture;
        const folders = yield* TaskFolders.TaskFolders;
        state.workspaceRoot = yield* repository("project");
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        const {
          taskFolder: { projectPath: worktreePath },
        } = yield* folders.create({
          plan,
          branch: "merged",
          projectStart: { refName: "main", baseRefName: "main" },
        });
        state.thread = { worktreePath, branch: "merged" };
        cwdOverride =
          scenario === "inside node_modules" ? `${worktreePath}/node_modules/tool` : worktreePath;
        const cleanup = yield* folders
          .cleanupMerged({
            threadId,
            projectId,
            worktreePath,
            branch: "merged",
            deleteBranch: false,
            authorize: Effect.void,
            checkSharer: () => Effect.void,
            record: (worktreeCleanupState) =>
              Effect.sync(() => {
                state.thread = { ...state.thread!, worktreeCleanupState };
              }),
          })
          .pipe(Effect.provideService(HostProcess.UserId, 123));
        switch (scenario) {
          case "bounded parallel scan":
            assert.equal(cleanup.checkouts[0]?.status, "removed", JSON.stringify(cleanup));
            assert.isAbove(peak, 1);
            assert.isAtMost(peak, 16);
            assert.equal(probes, 4 * 64);
            break;
          case "unreadable cwd":
          case "stat permission denied":
          case "stat not found":
          case "readlink not found":
          case "another UID":
          case "vanished":
            assert.equal(cleanup.checkouts[0]?.status, "removed", JSON.stringify(cleanup));
            assert.isFalse(yield* fileSystem.exists(worktreePath));
            break;
          case "inside node_modules":
          case "still in the workspace":
            assert.equal(cleanup.checkouts[0]?.status, "kept", JSON.stringify(cleanup));
            assert.equal(
              cleanup.checkouts[0]?.reason,
              "A process or terminal is still in the workspace: pid 42 (bash).",
            );
            assert.isUndefined(state.thread.worktreeCleanupState);
            assert.isTrue(yield* fileSystem.exists(worktreePath));
            break;
          case "listing denied":
          case "stat unknown":
          case "readlink busy":
            assert.equal(cleanup.checkouts[0]?.status, "kept", JSON.stringify(cleanup));
            assert.include(
              cleanup.checkouts[0]?.reason ?? "",
              "Could not verify process quiescence",
            );
            assert.isUndefined(state.thread.worktreeCleanupState);
            assert.isTrue(yield* fileSystem.exists(worktreePath));
            break;
          case "non-Linux":
            assert.equal(cleanup.checkouts[0]?.status, "kept");
            assert.include(cleanup.checkouts[0]?.reason ?? "", "unavailable on this platform");
            assert.isUndefined(state.thread.worktreeCleanupState);
            assert.isTrue(yield* fileSystem.exists(worktreePath));
            break;
        }
      }),
    {
      platform: scenario === "non-Linux" ? "darwin" : "linux",
      fileSystem: (fs) =>
        FileSystem.FileSystem.of({
          ...fs,
          readDirectory: (target, options) =>
            target === "/proc"
              ? scenario === "listing denied"
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readDirectory",
                    }),
                  )
                : Effect.succeed(
                    scenario === "bounded parallel scan"
                      ? Array.from({ length: 64 }, (_, i) => String(i + 1))
                      : ["42"],
                  )
              : fs.readDirectory(target, options),
          stat: (target) =>
            scenario === "bounded parallel scan" && target.startsWith("/proc/")
              ? Effect.gen(function* () {
                  probes++;
                  peak = Math.max(peak, ++active);
                  yield* Effect.yieldNow;
                  active--;
                  return { ...(yield* fs.stat("/proc")), uid: Option.some(456) };
                })
              : target === "/proc/42"
                ? scenario === "stat permission denied"
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "stat",
                      }),
                    )
                  : scenario === "stat unknown"
                    ? Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "stat",
                        }),
                      )
                    : scenario === "stat not found"
                      ? Effect.fail(
                          PlatformError.systemError({
                            _tag: "NotFound",
                            module: "FileSystem",
                            method: "stat",
                          }),
                        )
                      : fs.stat("/proc").pipe(
                          Effect.map((info) => ({
                            ...info,
                            uid: Option.some(scenario === "another UID" ? 456 : 123),
                          })),
                        )
                : fs.stat(target),
          readLink: (target) =>
            target === "/proc/42/cwd"
              ? scenario === "unreadable cwd"
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readLink",
                    }),
                  )
                : scenario === "readlink busy"
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "Busy",
                        module: "FileSystem",
                        method: "readLink",
                      }),
                    )
                  : scenario === "vanished"
                    ? Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "readLink",
                          cause: { code: "ESRCH" },
                        }),
                      )
                    : scenario === "readlink not found"
                      ? Effect.fail(
                          PlatformError.systemError({
                            _tag: "NotFound",
                            module: "FileSystem",
                            method: "readLink",
                          }),
                        )
                      : scenario === "still in the workspace" || scenario === "inside node_modules"
                        ? Effect.succeed(cwdOverride ?? "")
                        : fs.readLink(target)
              : fs.readLink(target),
          readFileString: (target, encoding) =>
            target === "/proc/42/comm" &&
            (scenario === "still in the workspace" || scenario === "inside node_modules")
              ? Effect.succeed("bash\n")
              : fs.readFileString(target, encoding),
        }),
    },
  );
});

it.effect(
  "preserves checkout proofs through restore and resumes partial cleanup after reopening SQLite",
  () =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository, run } = yield* fixture;
      const config = yield* ServerConfig.ServerConfig;
      const project = yield* repository("project");
      const keptSource = yield* repository("project/keep");
      const branch = "cold-restart";
      const oldDirectory = path.join(tmp, "old-managed");
      const reservationPath = path.join(oldDirectory, "project", branch);
      let moved = false;
      const state: TaskFoldersTestState = { workspaceRoot: project, thread: null };
      const db = SqlitePersistence.layerFromPath(path.join(tmp, "state.sqlite"));
      const services = () =>
        layerTaskFoldersWithGit(state, {
          persistence: db,
          liveProjections: true,
          settings: moved
            ? {
                worktreesDirectory: config.worktreesDir,
                previousWorktreesDirectories: [oldDirectory],
              }
            : { worktreesDirectory: oldDirectory },
        });
      const input = {
        threadId,
        projectId,
        worktreePath: reservationPath,
        branch,
        deleteBranch: true,
        authorize: Effect.void,
        checkSharer: () => Effect.void,
      };
      const persist = Effect.fnUntraced(
        function* (worktreeCleanupState: WorktreeCleanupState) {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const thread = yield* projections.getThread(threadId);
          yield* projections.apply({
            id: EventId.make(`event:cold-restart:${worktreeCleanupState.status}`),
            threadId,
            occurredAt: thread.updatedAt,
            type: "thread.worktree-cleanup.updated",
            payload: { worktreeCleanupState },
          });
        },
        Effect.mapError(
          (cause) => new TaskFolderError({ operation: "remove", detail: String(cause) }),
        ),
      );
      const interrupted = new TaskFolderError({
        operation: "remove",
        detail: "Progress write failed.",
      });
      const beforeRestore = yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          reservationPath,
          projectStart: { refName: "main", baseRefName: "main" },
        });
        assert.equal(taskFolder.projectPath, input.worktreePath);
        yield* seedLegacyRepository(taskFolder, keptSource, branch);
        const before = (yield* store.findContaining(taskFolder.root))!;
        yield* folders.restore({
          taskFolder: (yield* folders.find(taskFolder.root))!,
          recreate: () => Effect.die("No checkout should need recreation."),
        });
        const thread = idleThreadProjection({
          ...liveThreadShell(threadId),
          projectId,
          worktreePath: taskFolder.projectPath,
          branch,
        }).thread;
        yield* projections.apply({
          id: EventId.make("event:cold-restart:created"),
          threadId,
          occurredAt: thread.createdAt,
          type: "thread.created",
          payload: thread,
        });
        return before;
      }).pipe(Effect.provide(services()));
      const keptPath = beforeRestore.repositories.find(
        ({ repositoryPath }) => repositoryPath === keptSource,
      )!.worktreePath;

      yield* Effect.gen(function* () {
        const store = yield* TaskFolderStore.TaskFolderStore;
        const folders = yield* TaskFolders.TaskFolders;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const after = (yield* store.findContaining(input.worktreePath))!;
        assert.deepEqual(after.primary, beforeRestore.primary);
        assert.deepEqual(after.tracked, beforeRestore.tracked);
        assert.equal(after.reservedBranch, branch);
        assert.deepEqual(
          after.repositories.map(({ repositoryPath }) => repositoryPath),
          [keptSource],
        );
        const result = yield* folders.cleanupMerged({
          ...input,
          record: (saved) =>
            saved.checkouts.some(({ status }) => status === "removed")
              ? Effect.fail(interrupted)
              : persist(saved).pipe(
                  Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
                ),
        });
        assert.equal(
          result.checkouts.find(({ path }) => path === keptPath)?.status,
          "removed",
          JSON.stringify(result),
        );
        assert.isTrue(result.reconciliationPending);
        assert.include(result.reconciliationReason!, "Progress write failed");
        assert.isFalse(yield* fileSystem.exists(keptPath));
        assert.isTrue(yield* fileSystem.exists(input.worktreePath));
      }).pipe(Effect.provide(services()));

      moved = true;
      yield* Effect.gen(function* () {
        const store = yield* TaskFolderStore.TaskFolderStore;
        const folders = yield* TaskFolders.TaskFolders;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const pending = (yield* projections.getThread(threadId)).worktreeCleanupState!;
        assert.equal(pending.status, "pending");
        assert.isEmpty(pending.checkouts);
        assert.isNotNull(yield* store.findContaining(input.worktreePath));
        const result = yield* folders.cleanupMerged({
          ...input,
          previous: pending,
          record: (saved) =>
            persist(saved).pipe(
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
            ),
        });
        assert.deepEqual(
          result.checkouts.map(({ status }) => status),
          ["already_removed", "removed"],
          JSON.stringify(result),
        );
        assert.deepEqual(
          result.branches.map(({ status }) => status),
          ["removed", "removed"],
        );
        assert.equal(yield* run(keptSource, "branch", "--list", branch), "");
        assert.equal(yield* run(project, "branch", "--list", branch), "");
        assert.isNull(yield* store.findContaining(input.worktreePath));
        assert.equal(
          (yield* projections.getThread(threadId)).worktreeCleanupState?.status,
          "completed",
        );
      }).pipe(Effect.provide(services()));
    }).pipe(Effect.provide(testDependencies)),
);

it.effect(
  "preserves recorded branch removals on resume and refuses to delete a recreated branch",
  () =>
    Effect.gen(function* () {
      const { path, tmp, repository, run } = yield* fixture;
      const project = yield* repository("project");
      const trackedSource = yield* repository("project/lib");
      const branch = "feature/recreated-ref";
      const state: TaskFoldersTestState = { workspaceRoot: project, thread: null };
      const db = SqlitePersistence.layerFromPath(path.join(tmp, "recreated.sqlite"));
      const services = () =>
        layerTaskFoldersWithGit(state, {
          persistence: db,
        });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
        });
        state.thread = { worktreePath: taskFolder.projectPath, branch };
        const trackedCheckout = yield* seedLegacyRepository(taskFolder, trackedSource, branch);
        const interrupted = new TaskFolderError({
          operation: "remove",
          detail: "Stop after first repository branch removal.",
        });
        let savedPending: WorktreeCleanupState | undefined;
        const first = yield* folders.cleanupMerged({
          threadId,
          worktreePath: taskFolder.projectPath,
          branch,
          projectId,
          deleteBranch: true,
          authorize: Effect.void,
          checkSharer: () => Effect.void,
          record: (next) =>
            Effect.suspend(() => {
              // Stop right after the first repository's branch is recorded as removed.
              if (
                savedPending?.branches.some(
                  (entry) => entry.path === trackedCheckout && entry.status === "removed",
                ) &&
                next.checkouts.some(
                  (entry) => entry.path === taskFolder.projectPath && entry.status === "removed",
                )
              ) {
                return Effect.fail(interrupted);
              }
              savedPending = next;
              state.thread = { ...state.thread!, worktreeCleanupState: next };
              return Effect.void;
            }),
        });
        assert.isTrue(first.reconciliationPending, JSON.stringify(first));
        assert.equal(
          savedPending?.branches.find((entry) => entry.path === trackedCheckout)?.status,
          "removed",
        );
        assert.equal(yield* run(trackedSource, "branch", "--list", branch), "");

        // Someone recreates the removed branch name at an integrated commit before resume.
        yield* run(trackedSource, "branch", branch, "main");
        const replacementOid = yield* run(trackedSource, "rev-parse", `refs/heads/${branch}`);

        const previous = savedPending;
        assert.isDefined(previous);
        if (!previous) {
          return;
        }
        const resumed = yield* folders.cleanupMerged({
          threadId,
          worktreePath: taskFolder.projectPath,
          branch,
          projectId,
          deleteBranch: true,
          previous,
          authorize: Effect.void,
          checkSharer: () => Effect.void,
          record: () => Effect.void,
        });
        assert.isTrue(resumed.reconciliationPending, JSON.stringify(resumed));
        assert.include(resumed.reconciliationReason!, "reappeared");
        assert.equal(
          resumed.branches.find((entry) => entry.path === trackedCheckout)?.status,
          "removed",
        );
        assert.equal(
          yield* run(trackedSource, "rev-parse", `refs/heads/${branch}`),
          replacementOid,
        );
      }).pipe(Effect.provide(services()));
    }).pipe(Effect.provide(testDependencies)),
);

it.effect.each(["same", "descendant"])(
  "preserves a %s replacement when recording a branch deletion fails",
  (replacement) =>
    withState((state) =>
      Effect.gen(function* () {
        const { repository, run } = yield* fixture;
        const project = yield* repository("project");
        state.workspaceRoot = project;
        const folders = yield* TaskFolders.TaskFolders;
        const {
          taskFolder: { projectPath: worktreePath },
          branch,
        } = yield* create("merged");
        state.thread = { worktreePath, branch };
        const input = {
          threadId,
          projectId,
          worktreePath,
          branch,
          deleteBranch: true,
          authorize: Effect.void,
          checkSharer: () => Effect.void,
        };
        const first = yield* folders.cleanupMerged({
          ...input,
          record: (next) =>
            Effect.suspend(() => {
              if (next.branches.some((entry) => entry.status === "removed"))
                return Effect.fail(
                  new TaskFolderError({ operation: "remove", detail: "progress failed" }),
                );
              state.thread = { worktreePath, branch, worktreeCleanupState: next };
              return Effect.void;
            }),
        });
        assert.isTrue(first.reconciliationPending);
        assert.equal(yield* run(project, "branch", "--list", branch), "");
        if (replacement === "descendant")
          yield* run(project, "commit", "--allow-empty", "-m", "integrated");
        yield* run(project, "branch", branch, "main");
        const resumed = yield* folders.cleanupMerged({ ...input, record: () => Effect.void });
        assert.equal(resumed.branches[0]?.status, "kept", JSON.stringify(resumed));
        assert.equal(
          yield* run(project, "rev-parse", branch),
          yield* run(project, "rev-parse", "main"),
        );
      }),
    ),
);

it.effect(
  "recognizes relative worktree pointers and a project below the repository top level",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { repository, path, fileSystem, run } = yield* fixture;
        const project = yield* repository("project");
        state.workspaceRoot = path.join(project, "nested");
        yield* fileSystem.makeDirectory(state.workspaceRoot);
        const folders = yield* TaskFolders.TaskFolders;
        const { taskFolder, branch } = yield* create("merged");
        const worktreePath = taskFolder.projectPath;
        state.thread = { worktreePath, branch };
        const dir = yield* run(worktreePath, "rev-parse", "--absolute-git-dir");
        const pointer = path.join(dir, "gitdir");
        const original = yield* fileSystem.readFileString(pointer);
        yield* fileSystem.writeFileString(
          pointer,
          path.relative(dir, path.join(worktreePath, ".git")) + "\n",
        );
        yield* folders.restore({ taskFolder, recreate: () => Effect.die("already present") });
        yield* fileSystem.writeFileString(pointer, original);
        const result = yield* folders.cleanupMerged({
          threadId,
          projectId,
          worktreePath,
          branch,
          deleteBranch: false,
          authorize: Effect.void,
          checkSharer: () => Effect.void,
          record: () => Effect.void,
        });
        assert.equal(result.checkouts[0]?.status, "removed", JSON.stringify(result));
      }),
    ),
);

const landing = Effect.fnUntraced(function* (state: TaskFoldersTestState) {
  const { fileSystem, path, repository, run } = yield* fixture;
  const folders = yield* TaskFolders.TaskFolders;
  const project = yield* repository("project");
  state.workspaceRoot = project;
  const { taskFolder, branch } = yield* create("child-work");
  const worktreePath = taskFolder.projectPath;
  state.thread = { worktreePath, branch };
  const commit = Effect.fnUntraced(function* (cwd: string, name: string, text: string) {
    yield* fileSystem.writeFileString(path.join(cwd, name), text);
    yield* run(cwd, "add", name);
    yield* run(cwd, "commit", "-m", `${name}: ${text}`);
  });
  const input: Parameters<typeof folders.cleanupMerged>[0] = {
    threadId,
    projectId,
    worktreePath,
    branch,
    deleteBranch: true,
    authorize: Effect.void,
    checkSharer: () => Effect.void,
    record: (worktreeCleanupState) =>
      Effect.sync(() => {
        state.thread = { ...state.thread!, worktreeCleanupState };
      }),
  };
  const cleanup = folders.cleanupMerged(input);
  return { fileSystem, path, run, project, worktreePath, branch, commit, input, cleanup };
});

it.effect.each([
  "ignored setup files",
  "untracked file",
  "modified file",
  "ignored files kept by settings",
  "node_modules kept by settings",
  "worktree in an ignored folder",
  "setup links and hook folder",
  ".env file",
  "ignored file in a tracked build folder",
  "database in an ignored folder",
  "dev state beside setup markers",
  "regular file named node_modules",
  "clone in an ignored folder",
  "clone inside node_modules",
  "clone inside node_modules kept by settings",
] as const)("tells setup output from work in a merged checkout (%s)", (scenario) =>
  withState(
    (state) =>
      Effect.gen(function* () {
        const { fileSystem, path, run, project, worktreePath, branch, commit, cleanup } =
          yield* landing(state);
        yield* fileSystem.writeFileString(
          path.join(project, ".git/info/exclude"),
          "node_modules\n.hobotnica/\n.env\n.repos\n.vite-hooks/_/\ndata/\nvendor/\n",
        );
        yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules/pkg"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(path.join(worktreePath, "node_modules/pkg/i.js"), "1");
        if (
          scenario !== "node_modules kept by settings" &&
          scenario !== "clone inside node_modules kept by settings"
        ) {
          yield* fileSystem.makeDirectory(path.join(worktreePath, ".hobotnica"));
          yield* fileSystem.writeFileString(path.join(worktreePath, ".hobotnica/setup-done"), "");
        }
        if (scenario === "untracked file")
          yield* fileSystem.writeFileString(path.join(worktreePath, "notes.md"), "mine");
        if (scenario === "modified file")
          yield* fileSystem.writeFileString(path.join(worktreePath, "README.md"), "mine");
        const nested = path.join(worktreePath, ".hobotnica/nested");
        if (scenario === "worktree in an ignored folder") {
          yield* run(project, "worktree", "add", "-q", "-b", "nested", nested, "main");
          yield* fileSystem.writeFileString(path.join(nested, "notes.md"), "mine");
        }
        const write = Effect.fnUntraced(function* (name: string) {
          const target = path.join(worktreePath, name);
          yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
          yield* fileSystem.writeFileString(target, "mine");
        });
        switch (scenario) {
          case "setup links and hook folder":
            yield* fileSystem.symlink(
              path.join(project, ".repos"),
              path.join(worktreePath, ".repos"),
            );
            yield* write(".vite-hooks/_/pre-push");
            break;
          case ".env file":
            yield* write(".env");
            break;
          case "ignored file in a tracked build folder":
            yield* commit(worktreePath, "README.md", "changed\n");
            yield* write("build/tracked.txt");
            yield* run(worktreePath, "add", "build/tracked.txt");
            yield* run(worktreePath, "commit", "-m", "build");
            yield* run(project, "merge", "--ff-only", branch);
            yield* write("build/.env");
            break;
          case "database in an ignored folder":
            yield* write("data/local.db");
            break;
          case "dev state beside setup markers":
            yield* write(".hobotnica/dev/state.sqlite");
            break;
          case "regular file named node_modules":
            yield* write("packages/node_modules");
            break;
          case "clone in an ignored folder":
            yield* run(project, "clone", "-q", project, path.join(worktreePath, "vendor/clone"));
            break;
          case "clone inside node_modules":
          case "clone inside node_modules kept by settings":
            yield* run(
              project,
              "clone",
              "-q",
              project,
              path.join(worktreePath, "node_modules/@scope/clone"),
            );
            break;
        }
        const [checkout] = (yield* cleanup).checkouts;
        const clone = `The checkout contains another repository: ${worktreePath}/node_modules/@scope/clone`;
        const reason = {
          "ignored setup files": undefined,
          "node_modules kept by settings": undefined,
          "untracked file": `The checkout has local or untracked files: ${worktreePath}`,
          "modified file": `The checkout has local or untracked files: ${worktreePath}`,
          "ignored files kept by settings": `The checkout has ignored files: ${worktreePath}/.hobotnica`,
          "worktree in an ignored folder": `The checkout contains another worktree: ${nested}`,
          "setup links and hook folder": undefined,
          ".env file": `The checkout has ignored files: ${worktreePath}/.env`,
          "ignored file in a tracked build folder": `The checkout has ignored files: ${worktreePath}/build/.env`,
          "database in an ignored folder": `The checkout has ignored files: ${worktreePath}/data`,
          "dev state beside setup markers": `The checkout has ignored files: ${worktreePath}/.hobotnica/dev`,
          "regular file named node_modules": `The checkout has ignored files: ${worktreePath}/packages/node_modules`,
          "clone in an ignored folder": `The checkout has ignored files: ${worktreePath}/vendor`,
          "clone inside node_modules": clone,
          "clone inside node_modules kept by settings": clone,
        }[scenario];
        assert.deepEqual(
          checkout,
          reason === undefined
            ? { path: worktreePath, status: "removed" }
            : { path: worktreePath, status: "kept", reason },
        );
        assert.equal(yield* fileSystem.exists(worktreePath), reason !== undefined);
      }),
    scenario.endsWith("kept by settings")
      ? { settings: { storageCleanup: { worktreeKeepWhen: "any-local-files" } } }
      : undefined,
  ),
);

it.effect.each([
  ["idle subagent", "removed"],
  ["busy subagent", "kept"],
  ["fork", "kept"],
  ["subagent with a running script", "kept"],
  ["local files", "kept"],
  ["subagent the fence missed", "pending"],
  ["script started after the fence", "pending"],
] as const)(
  "removes a shared checkout only once its subagents retired (%s)",
  ([scenario, outcome]) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, run, project, worktreePath, branch, input } =
          yield* landing(state);
        const folders = yield* TaskFolders.TaskFolders;
        const sharerId = ThreadId.make("thread:sharer");
        state.others = [
          {
            ...liveThreadShell(sharerId, scenario === "busy subagent" ? {} : { activeRunId: null }),
            status: "completed",
            worktreePath,
            branch,
            lineage: {
              parentThreadId: threadId,
              rootThreadId: threadId,
              relationshipToParent: scenario === "fork" ? "fork" : "subagent",
            },
          },
        ];
        if (scenario === "local files")
          yield* fileSystem.writeFileString(path.join(worktreePath, "notes.md"), "mine");
        let fenced = false;
        const checked: Array<ThreadId> = [];
        const result = yield* folders.cleanupMerged({
          ...input,
          checkSharer: (id) =>
            Effect.suspend(() => {
              checked.push(id);
              return scenario === "subagent with a running script" ||
                (scenario === "script started after the fence" && fenced)
                ? Effect.fail(
                    new TaskFolderError({ operation: "remove", detail: "A script is active." }),
                  )
                : Effect.void;
            }),
          record: (worktreeCleanupState) =>
            input.record(worktreeCleanupState).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  fenced = true;
                  if (scenario === "subagent the fence missed") return;
                  state.others = state.others!.map((shell) => ({ ...shell, worktreeCleanupState }));
                }),
              ),
            ),
        });
        const detail = JSON.stringify(result);
        const removed = outcome === "removed";
        assert.equal(fenced, outcome !== "kept", detail);
        assert.equal(result.reconciliationPending ?? false, outcome === "pending", detail);
        assert.equal(yield* fileSystem.exists(worktreePath), !removed);
        assert.equal(yield* run(project, "branch", "--list", branch), removed ? "" : `+ ${branch}`);
        assert.include(
          outcome === "pending"
            ? (result.reconciliationReason ?? "")
            : (result.checkouts[0]?.reason ?? ""),
          {
            "idle subagent": "",
            "busy subagent": `Subagent ${sharerId} shares this worktree`,
            fork: "Another thread binds this worktree.",
            "subagent with a running script": "A script is active.",
            "local files": "The checkout has local or untracked files",
            "subagent the fence missed": `Subagent ${sharerId} shares this worktree`,
            "script started after the fence": "A script is active.",
          }[scenario],
        );
        if (removed) {
          assert.deepEqual(
            [...result.checkouts, ...result.branches].map(({ status }) => status),
            ["removed", "removed"],
          );
          // Once before the fence, then again before the removal.
          assert.isAtLeast(checked.length, 2);
        }
        assert.isTrue(checked.every((id) => id === sharerId));
      }),
    ),
);

it.effect.each([
  ["squash", true],
  ["squash of a branch with a merge commit", true],
  ["rebase", true],
  ["parent branch", true],
  ["fetched default branch", true],
  ["unmerged", false],
  ["partly landed", false],
  ["work added after the squash", false],
  ["work only in a merge commit", false],
  ["reverted on the branch", false],
  ["whitespace changed after the squash", false],
  ["whitespace change hidden by a merge driver", false],
  ["squash reverted on main", false],
  ["cherry-pick reverted on main", false],
  ["same lines rewritten on main after the squash", false],
] as const)("removes a checkout only when its work landed (%s)", ([scenario, landed]) =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, project, worktreePath, branch, commit, cleanup } =
        yield* landing(state);
      yield* commit(worktreePath, "a.txt", "one\n");
      if (scenario !== "partly landed") yield* commit(worktreePath, "a.txt", "one\ntwo\n");
      const squash = Effect.gen(function* () {
        yield* run(project, "merge", "--squash", branch);
        yield* run(project, "commit", "-m", "squashed");
      });
      switch (scenario) {
        case "squash":
          yield* commit(project, "other.txt", "main moved\n");
          yield* squash;
          yield* commit(project, "other.txt", "main moved again\n");
          break;
        case "same lines rewritten on main after the squash":
          yield* squash;
          yield* commit(project, "a.txt", "one\ntwo\nthree\n");
          break;
        case "whitespace changed after the squash":
          yield* squash;
          yield* commit(worktreePath, "a.txt", "one\n  two\n");
          break;
        case "whitespace change hidden by a merge driver":
          yield* squash;
          yield* run(project, "config", "merge.ours.driver", "true");
          yield* commit(project, ".gitattributes", "*.txt merge=ours\n");
          yield* commit(worktreePath, "a.txt", "one\n  two\n");
          break;
        case "squash reverted on main":
          yield* squash;
          yield* run(project, "revert", "--no-edit", "HEAD");
          break;
        case "cherry-pick reverted on main":
          yield* commit(project, "other.txt", "main moved\n");
          yield* run(project, "cherry-pick", `main..${branch}`);
          yield* run(project, "revert", "--no-edit", "HEAD~2..HEAD");
          break;
        case "squash of a branch with a merge commit":
          yield* commit(project, "other.txt", "main moved\n");
          yield* run(worktreePath, "merge", "--no-edit", "main");
          yield* squash;
          break;
        case "rebase":
          yield* commit(project, "other.txt", "main moved\n");
          yield* run(project, "cherry-pick", `main..${branch}`);
          break;
        case "parent branch":
          state.parentBranch = "feature";
          yield* run(project, "branch", "feature", branch);
          break;
        case "fetched default branch": {
          const origin = path.join(path.dirname(project), "origin.git");
          yield* run(project, "clone", "-q", "--bare", project, origin);
          yield* run(project, "remote", "add", "origin", origin);
          yield* run(project, "fetch", "-q", "origin");
          yield* run(project, "remote", "set-head", "origin", "main");
          yield* run(project, "push", "-q", "origin", `${branch}:main`);
          // As if another clone had pushed: the tracking ref still names the old tip.
          yield* run(project, "update-ref", "refs/remotes/origin/main", "main");
          assert.equal(
            yield* run(project, "rev-parse", "origin/main"),
            yield* run(project, "rev-parse", "main"),
          );
          break;
        }
        case "unmerged":
          break;
        case "partly landed":
          yield* run(project, "cherry-pick", branch);
          yield* commit(worktreePath, "b.txt", "not landed\n");
          break;
        case "work added after the squash":
          yield* squash;
          yield* commit(worktreePath, "b.txt", "not landed\n");
          break;
        case "work only in a merge commit":
          yield* commit(project, "other.txt", "main moved\n");
          yield* run(project, "cherry-pick", `main..${branch}`);
          yield* run(worktreePath, "merge", "--no-commit", "--no-ff", "main~2");
          yield* fileSystem.writeFileString(path.join(worktreePath, "b.txt"), "not landed\n");
          yield* run(worktreePath, "add", "b.txt");
          yield* run(worktreePath, "commit", "-m", "merge with work");
          break;
        case "reverted on the branch":
          yield* run(worktreePath, "rm", "-q", "a.txt");
          yield* run(worktreePath, "commit", "-m", "drop");
          break;
      }
      const result = yield* cleanup;
      assert.equal(
        result.checkouts[0]?.status,
        landed ? "removed" : "kept",
        JSON.stringify(result),
      );
      if (!landed)
        assert.equal(
          result.checkouts[0]?.reason,
          `The checkout tip is not integrated: ${worktreePath}`,
        );
      assert.equal(yield* fileSystem.exists(worktreePath), !landed);
      assert.equal(
        yield* run(project, "branch", "--list", "--format=%(refname:short)", branch),
        landed ? "" : branch,
      );
    }),
  ),
);

it.effect("directs invalid worktreesDirectory errors to Settings → General → System", () =>
  Effect.gen(function* () {
    for (const worktreesDirectory of ["relative/worktrees", "/"]) {
      const error = yield* TaskFolders.TaskFolders.pipe(
        Effect.flatMap((folders) => folders.worktreesDirectory),
        Effect.flip,
        Effect.provide(
          layerFor({ workspaceRoot: "/repo", thread: null }, { settings: { worktreesDirectory } }),
        ),
      );
      assert.include(
        error.detail,
        "worktreesDirectory in userdata/settings.json (Settings → General → System)",
      );
      assert.notInclude(error.detail, "Settings → Worktrees");
    }
  }),
);
