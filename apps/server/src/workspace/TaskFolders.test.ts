import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  type ManagedPolicyDocument,
  type ProjectTrackedFolder,
  RunId,
  type WorktreeCleanupState,
  TaskFolderError,
  ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { projectFolderId } from "@hobotnica/shared/git";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { withWorkspaceLease, withVerificationReservation } from "./workspaceLease.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  revokeCreateCommand,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "./TaskFolders.testkit.ts";

const threadId = ThreadId.make("thread:task-folders");

const layerFor = (
  state: TaskFoldersTestState,
  policy?: ManagedPolicyDocument,
  options?: Parameters<typeof layerTaskFoldersWithGit>[2],
) => layerTaskFoldersWithGit(state, policy, options).pipe(Layer.provideMerge(testDependencies));

const testDependencies = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "hobotnica-task-folders-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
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
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    yield* run(folder, "init", "-b", "main");
    yield* run(folder, "config", "user.email", "task-folders@example.test");
    yield* run(folder, "config", "user.name", "Task folders");
    yield* fileSystem.writeFileString(path.join(folder, "README.md"), `${relative}\n`);
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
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

const tracked = (...folders: ReadonlyArray<string>): ReadonlyArray<ProjectTrackedFolder> =>
  folders.map((folder) => ({ path: folder, name: folder.split(/[\\/]/).at(-1)! }));

const create = Effect.fnUntraced(function* (
  branch: string,
  repositories?: ReadonlyArray<{ readonly path: string }>,
  baseBranch?: string,
) {
  const taskFolders = yield* TaskFolders.TaskFolders;
  const plan = yield* taskFolders.plan({ projectId, repositories });
  assert.isNotNull(plan);
  return yield* taskFolders.create({
    plan: plan!,
    branch,
    projectStart: { refName: "main", baseRefName: "main" },
    baseBranch,
    startFromOrigin: false,
    projectCommands: "permitted",
  });
});

const withState = <A, E>(
  test: (
    state: TaskFoldersTestState,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>> | Scope.Scope>,
  policy?: ManagedPolicyDocument,
  options?: Parameters<typeof layerTaskFoldersWithGit>[2],
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  return test(state).pipe(Effect.provide(layerFor(state, policy, options)), Effect.scoped);
};

it.live(
  "reuses the claimed suffix and checkout on replay, and preserves a conflicting checkout",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { path, tmp, run, repository, worktreeCount } = yield* fixture;
        const project = yield* repository("project");
        const sibling = yield* repository("sibling");
        state.workspaceRoot = project;
        state.trackedFolders = tracked(sibling);
        const folders = yield* TaskFolders.TaskFolders;
        const plan = (yield* folders.plan({ projectId }))!;
        const branch = "hbt/child/fix-example";
        yield* run(sibling, "branch", branch);
        const pinnedCommit = yield* run(project, "rev-parse", "HEAD");
        const input = {
          plan,
          branch,
          reservationPath: path.join(tmp, "reserved-child"),
          projectStart: { refName: pinnedCommit, baseRefName: "main", pinnedCommit },
          startFromOrigin: false,
          projectCommands: "permitted" as const,
        };
        const first = yield* folders.create(input);
        assert.equal(first.branch, branch + "-2");
        const second = yield* folders.create(input);
        assert.equal(second.branch, first.branch);
        assert.deepEqual(second.taskFolder, first.taskFolder);
        assert.equal(yield* worktreeCount(project), 2);
        assert.equal(yield* worktreeCount(sibling), 2);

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
        startFromOrigin: false,
        projectCommands: "permitted" as const,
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
        startFromOrigin: false,
        projectCommands: "permitted" as const,
      };
      const first = yield* folders.create(input);
      assert.deepEqual((yield* folders.create(input)).taskFolder, first.taskFolder);
      assert.equal(yield* worktreeCount(root), 2);
    }),
  ),
);

it.live("lays a plain wrapper out as links around its repositories' worktrees", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, isLink } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/services/api");
      const web = yield* repository("shop/web");
      const unpicked = yield* repository("shop/unpicked");
      yield* fileSystem.makeDirectory(path.join(shop, "notes"));
      yield* fileSystem.makeDirectory(path.join(shop, ".git-not"));
      yield* fileSystem.writeFileString(path.join(shop, "AGENTS.md"), "root rules\n");
      yield* fileSystem.writeFileString(path.join(shop, "services", "README.md"), "services\n");
      const unborn = path.join(shop, "unborn");
      yield* fileSystem.makeDirectory(unborn);
      yield* run(unborn, "init", "-b", "main");
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api, web, unpicked, unborn, path.join(shop, "notes"));

      const { taskFolder, branch } = yield* create("feature", [
        { path: api },
        { path: web },
        { path: unborn },
      ]);
      const root = taskFolder.root;

      assert.equal(branch, "feature");
      assert.deepEqual(
        { ...taskFolder, repositories: taskFolder.repositories.toSorted(byName) },
        {
          root,
          projectId,
          projectRoot: shop,
          anchor: shop,
          projectPath: root,
          projectIsWorktree: false,
          repositories: [
            {
              repositoryPath: api,
              worktreePath: path.join(root, "services", "api"),
              name: "api",
            },
            { repositoryPath: web, worktreePath: path.join(root, "web"), name: "web" },
          ],
        },
      );
      // Shared with the original, never copied.
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "AGENTS.md")),
        path.join(shop, "AGENTS.md"),
      );
      assert.isTrue(yield* isLink(path.join(root, "notes")));
      // The folder leading to a repository is real, and still shows what else it holds.
      assert.isFalse(yield* isLink(path.join(root, "services")));
      assert.isTrue(yield* isLink(path.join(root, "services", "README.md")));
      // A tracked repository that was not chosen is absent: a link would be the original checkout.
      assert.isFalse(yield* fileSystem.exists(path.join(root, "unpicked")));
      // So is a chosen one with no commit yet, which has nothing to branch from.
      assert.isFalse(yield* fileSystem.exists(path.join(root, "unborn")));
      assert.isFalse(yield* fileSystem.exists(path.join(root, ".git")));
      for (const worktree of [path.join(root, "services", "api"), path.join(root, "web")]) {
        assert.equal(yield* run(worktree, "symbolic-ref", "--short", "HEAD"), "feature");
      }
      const taskFolders = yield* TaskFolders.TaskFolders;
      assert.deepEqual(yield* taskFolders.find(path.join(root, "web", "src")), taskFolder);

      // A file of the thread's own keeps the folder, and a folder that stays keeps its links.
      yield* fileSystem.writeFileString(path.join(root, "draft.md"), "mine\n");
      yield* taskFolders.remove({ root, force: false, forget: true, projectCommands: "permitted" });
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "AGENTS.md")),
        path.join(shop, "AGENTS.md"),
      );
    }),
  ),
);

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

it.live("keeps a Git project and its sibling repository side by side", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository, worktreeCount } = yield* fixture;
      const ctx = yield* repository("x/ctx");
      const app = yield* repository("x/app");
      // A submodule comes with its repository's worktree, however that repository sets it up.
      const lib = yield* repository("x/app/vendor/lib");
      yield* fileSystem.writeFileString(
        path.join(app, ".gitmodules"),
        '[submodule "lib"]\n\tpath = vendor/lib\n',
      );
      state.workspaceRoot = ctx;
      state.trackedFolders = tracked(app, lib);

      // Named by a client that cannot tell it apart, the submodule is left to its repository.
      const { taskFolder } = yield* create("feature", [{ path: app }, { path: lib }]);

      assert.equal(taskFolder.anchor, path.dirname(ctx));
      assert.equal(taskFolder.projectPath, path.join(taskFolder.root, "ctx"));
      assert.isTrue(taskFolder.projectIsWorktree);
      assert.deepEqual(taskFolder.repositories, [
        { repositoryPath: app, worktreePath: path.join(taskFolder.root, "app"), name: "app" },
      ]);
      // `../app` from the thread's folder is the thread's own checkout of it.
      assert.equal(
        yield* run(
          path.join(taskFolder.projectPath, "..", "app"),
          "symbolic-ref",
          "--short",
          "HEAD",
        ),
        "feature",
      );
      assert.equal(
        yield* run(taskFolder.projectPath, "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* worktreeCount(ctx), 2);
      assert.equal(yield* worktreeCount(lib), 1);

      // A file the thread left beside its checkouts keeps the folder, and the record of it.
      const taskFolders = yield* TaskFolders.TaskFolders;
      const { root } = taskFolder;
      yield* fileSystem.writeFileString(path.join(root, "notes.md"), "mine\n");
      const first = yield* taskFolders.remove({
        root,
        force: false,
        forget: true,
        projectCommands: "permitted",
      });
      assert.deepEqual(
        first.kept.map((entry) => entry.path),
        [root],
      );
      assert.isNotNull(yield* taskFolders.find(root));
      const second = yield* taskFolders.remove({
        root,
        force: true,
        forget: true,
        projectCommands: "permitted",
      });
      assert.deepEqual(second.kept, []);
      assert.isFalse(yield* fileSystem.exists(root));
      assert.isNull(yield* taskFolders.find(root));
    }),
  ),
);

it.effect("finds no common folder for two Windows drives instead of climbing forever", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    assert.equal(
      TaskFolders.commonAncestor(path, ["C:\\work\\shop", "C:\\work\\libs\\api"]),
      "C:\\work",
    );
    assert.isNull(TaskFolders.commonAncestor(path, ["C:\\work\\shop", "D:\\api"]));
    // A repository on another drive is left out of the layout, not in the way of the rest.
    assert.deepEqual(
      TaskFolders.layoutAnchor(path, "C:\\work\\shop", ["D:\\api", "C:\\work\\libs\\api"]),
      { anchor: "C:\\work", unreachable: ["D:\\api"] },
    );
  }).pipe(Effect.provide(NodePath.layerWin32)),
);

it.live.each([{ projectIsRepository: false }, { projectIsRepository: true }])(
  "gives two creations on one branch a folder each, project is a repository=$projectIsRepository",
  ({ projectIsRepository }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        const shop = projectIsRepository ? yield* repository("shop") : path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(api);

        // Git gives the branch to one of them; the other's rollback must leave that one's folder.
        const exits = yield* Effect.all(
          [Effect.exit(create("feature")), Effect.exit(create("feature"))],
          {
            concurrency: 2,
          },
        );

        const created = exits.flatMap((exit) =>
          Exit.isSuccess(exit) ? [exit.value.taskFolder] : [],
        );
        assert.isAtLeast(created.length, 1);
        assert.equal(new Set(created.map((taskFolder) => taskFolder.root)).size, created.length);
        for (const taskFolder of created) {
          assert.isTrue(yield* fileSystem.exists(path.join(taskFolder.root, "api", "README.md")));
        }
      }),
    ),
);

it.live.each([{ projectIsRepository: true }, { projectIsRepository: false }])(
  "answers an existing thread's worktree request with a task folder, project is a repository=$projectIsRepository",
  ({ projectIsRepository }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { path, tmp, run, repository } = yield* fixture;
        const shop = projectIsRepository ? yield* repository("shop") : path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        const web = yield* repository("web");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(api, web);
        const taskFolders = yield* TaskFolders.TaskFolders;
        const request = { cwd: shop, refName: "main", newRefName: "feature", path: null };

        const created = yield* taskFolders.createForProjectFolder(request, {
          projectCommands: "permitted",
        });

        const taskFolder = yield* taskFolders.find(created!.worktree.path);
        assert.deepEqual(created, {
          worktree: { path: taskFolder!.projectPath, refName: "feature" },
        });
        assert.equal(taskFolder!.projectIsWorktree, projectIsRepository);
        assert.sameMembers(
          taskFolder!.repositories.map((entry) => entry.repositoryPath),
          [api, web],
        );
        for (const worktree of [
          ...(projectIsRepository ? [taskFolder!.projectPath] : []),
          ...taskFolder!.repositories.map((entry) => entry.worktreePath),
        ]) {
          assert.equal(yield* run(worktree, "symbolic-ref", "--short", "HEAD"), "feature");
        }
        // A chosen path, an existing branch and a folder that is no project stay single worktrees.
        for (const single of [
          { ...request, path: path.join(tmp, "elsewhere") },
          { cwd: shop, refName: "main", path: null },
          { ...request, cwd: web },
        ]) {
          assert.isNull(
            yield* taskFolders.createForProjectFolder(single, { projectCommands: "permitted" }),
          );
        }
      }),
    ),
);

it.live("puts a clone the project ignores inside the project's worktree", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository } = yield* fixture;
      const project = yield* repository("p");
      yield* fileSystem.writeFileString(path.join(project, ".gitignore"), "vendor/\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "ignore vendor");
      const lib = yield* repository("p/vendor/lib");
      state.workspaceRoot = project;
      state.trackedFolders = tracked(lib);

      const { taskFolder } = yield* create("feature");

      assert.equal(taskFolder.projectPath, taskFolder.root);
      assert.equal(
        taskFolder.repositories[0]?.worktreePath,
        path.join(taskFolder.root, "vendor", "lib"),
      );
      assert.equal(
        yield* run(path.join(taskFolder.root, "vendor", "lib"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* run(taskFolder.root, "status", "--porcelain"), "");
    }),
  ),
);

it.live("creates the task folder when the project's checkout hook already linked a clone", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const project = yield* repository("p");
      yield* fileSystem.writeFileString(path.join(project, ".gitignore"), "vendor/\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "ignore vendor");
      const lib = yield* repository("p/vendor/lib");
      // Like many projects with vendored clones, a new worktree links them back to the checkout.
      const hooks = path.join(tmp, "hooks");
      yield* fileSystem.makeDirectory(hooks);
      yield* fileSystem.writeFileString(
        path.join(hooks, "post-checkout"),
        `#!/bin/sh\nmkdir -p vendor && ln -s "${lib}" vendor/lib\n`,
        { mode: 0o755 },
      );
      yield* run(project, "config", "core.hooksPath", hooks);
      state.workspaceRoot = project;
      state.trackedFolders = tracked(lib);

      const created = yield* create("feature").pipe(Effect.exit);

      assert.isTrue(Exit.isSuccess(created), String(Exit.isFailure(created) && created.cause));
    }),
  ),
);

it.live("leaves a hook's link to an empty folder alone", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const project = yield* repository("p");
      yield* fileSystem.writeFileString(path.join(project, ".gitignore"), "vendor/\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "ignore vendor");
      const lib = yield* repository("p/vendor/lib");
      const target = path.join(tmp, "empty");
      yield* fileSystem.makeDirectory(target);
      const hooks = path.join(tmp, "hooks");
      yield* fileSystem.makeDirectory(hooks);
      yield* fileSystem.writeFileString(
        path.join(hooks, "post-checkout"),
        `#!/bin/sh\nmkdir -p vendor && ln -s "${target}" vendor/lib\n`,
        { mode: 0o755 },
      );
      yield* run(project, "config", "core.hooksPath", hooks);
      state.workspaceRoot = project;
      state.trackedFolders = tracked(lib);

      const created = yield* create("feature").pipe(Effect.exit);

      assert.isTrue(Exit.isSuccess(created), String(Exit.isFailure(created) && created.cause));
      assert.deepStrictEqual(yield* fileSystem.readDirectory(target), []);
    }),
  ),
);

it.live("treats a project folder inside a larger repository as plain", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, repository, worktreeCount } = yield* fixture;
      const big = yield* repository("big");
      const pkg = path.join(big, "pkg");
      const tool = yield* repository("big/pkg/tool");
      yield* fileSystem.writeFileString(path.join(pkg, "notes.md"), "notes\n");
      state.workspaceRoot = pkg;
      state.trackedFolders = tracked(tool);

      const { taskFolder } = yield* create("feature");

      assert.isFalse(taskFolder.projectIsWorktree);
      assert.equal(taskFolder.projectPath, taskFolder.root);
      assert.isFalse(yield* fileSystem.exists(path.join(taskFolder.root, ".git")));
      assert.equal(
        yield* fileSystem.readLink(path.join(taskFolder.root, "notes.md")),
        path.join(pkg, "notes.md"),
      );
      // The parent repository is never checked out.
      assert.equal(yield* worktreeCount(big), 1);
      assert.equal(yield* worktreeCount(tool), 2);
    }),
  ),
);

it.live("adopts the checkouts a project's own layout command makes, and runs its teardown", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      // The project checks `api` out itself, copies its build cache and leaves `web` out.
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            // A plain project's folder is no worktree, even when the command leaves a `.git` there.
            create:
              'mkdir -p "$HOBOTNICA_WORKTREE_PROJECT_PATH/cache" && git init -q "$HOBOTNICA_WORKTREE_PROJECT_PATH" && printf %s "$HOBOTNICA_WORKTREE_REPOSITORIES" > "$HOBOTNICA_WORKTREE_PROJECT_PATH/chosen" && git -C "$HOBOTNICA_PROJECT_ROOT/api" worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_PROJECT_PATH/api" "$HOBOTNICA_WORKTREE_BASE"',
            // Cleanup never deletes files that exist only here, so the teardown clears its own.
            remove:
              'touch "$HOBOTNICA_PROJECT_ROOT/torn-down" && rm -rf "$HOBOTNICA_WORKTREE_PROJECT_PATH/cache" "$HOBOTNICA_WORKTREE_PROJECT_PATH/chosen" "$HOBOTNICA_WORKTREE_PROJECT_PATH/.git"',
          },
        }),
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api, web);
      yield* approveLayoutCommands;

      const { taskFolder } = yield* create("feature", undefined, "main");

      assert.isFalse(taskFolder.projectIsWorktree);
      assert.deepEqual(taskFolder.repositories, [
        { repositoryPath: api, worktreePath: path.join(taskFolder.root, "api"), name: "api" },
      ]);
      assert.isTrue(yield* fileSystem.exists(path.join(taskFolder.root, "cache")));
      assert.equal(
        yield* fileSystem.readFileString(path.join(taskFolder.root, "chosen")),
        `${api}\n${web}`,
      );
      assert.equal(
        yield* run(path.join(taskFolder.root, "api"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* worktreeCount(web), 1);

      // Storage cleanup inspects each checkout; the teardown runs once all of them may go.
      yield* (yield* TaskFolders.TaskFolders).remove({
        root: taskFolder.root,
        force: true,
        forget: true,
        projectCommands: "permitted",
        inspect: () => Effect.succeed({ keep: null, force: true }),
      });
      assert.isTrue(yield* fileSystem.exists(path.join(shop, "torn-down")));
      // What the teardown left is removed as usual.
      assert.equal(yield* worktreeCount(api), 1);
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));
    }),
  ),
);

it.live("keeps a checkout that gained work while its folder's remove command waited its turn", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const ran = path.join(tmp, "ran");
      // The project's teardown clears a checkout's drafts.
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: `mkdir -p "$HOBOTNICA_WORKTREE_PROJECT_PATH" && git -C "$HOBOTNICA_PROJECT_ROOT/api" worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_PROJECT_PATH/api"`,
            remove: `echo "$HOBOTNICA_WORKTREE_ROOT" >> "${ran}"; rm -f "$HOBOTNICA_WORKTREE_PROJECT_PATH/api/draft.txt"`,
          },
        }),
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api);
      yield* approveLayoutCommands;
      const first = (yield* create("first")).taskFolder;
      const second = (yield* create("second")).taskFolder;
      const draft = path.join(second.root, "api", "draft.txt");
      const taskFolders = yield* TaskFolders.TaskFolders;

      // The first removal's command holds the project's turn until it is let go.
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      state.onLayoutCommand = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
      );
      const holding = yield* taskFolders
        .remove({ root: first.root, force: true, forget: true, projectCommands: "permitted" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);

      // The second removal finds its checkout clean, then waits for the first one's command.
      const inspected = yield* Deferred.make<void>();
      const waiting = yield* taskFolders
        .remove({
          root: second.root,
          force: false,
          forget: true,
          projectCommands: "permitted",
          inspect: () =>
            fileSystem.exists(draft).pipe(
              Effect.orElseSucceed(() => true),
              Effect.map((hasDraft) => ({
                keep: hasDraft ? "has a draft" : null,
                force: false,
              })),
              Effect.tap(() => Deferred.succeed(inspected, undefined)),
            ),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(inspected);
      yield* fileSystem.writeFileString(draft, "work in progress\n");
      yield* Deferred.succeed(finish, undefined);

      yield* Fiber.join(holding);
      const removal = yield* Fiber.join(waiting);
      assert.equal(yield* fileSystem.readFileString(ran), `${first.root}\n`);
      assert.equal(yield* fileSystem.readFileString(draft), "work in progress\n");
      assert.deepInclude(removal.kept, {
        path: path.join(second.root, "api"),
        reason: "has a draft",
      });
    }),
  ),
);

it.live("rolls back adopted worktrees and keeps branches made by the layout command", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository, worktreeCount } = yield* fixture;
      const project = yield* repository("work/project");
      const api = yield* repository("work/api");
      yield* run(project, "branch", "feature");
      const existing = yield* run(project, "rev-parse", "feature");
      yield* fileSystem.writeFileString(
        path.join(project, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: [
              'git -C "$HOBOTNICA_PROJECT_ROOT" worktree add -q "$HOBOTNICA_WORKTREE_PROJECT_PATH" "$HOBOTNICA_WORKTREE_BRANCH"',
              'git -C "$HOBOTNICA_PROJECT_ROOT/../api" worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_ROOT/api"',
            ].join(" && "),
            remove:
              'git -C "$HOBOTNICA_PROJECT_ROOT/../api" worktree remove "$HOBOTNICA_WORKTREE_ROOT/api"',
          },
        }),
      );
      state.workspaceRoot = project;
      state.trackedFolders = tracked(api);
      yield* approveLayoutCommands;

      const { taskFolder, branch, createdBranchIn } = yield* create("feature");
      const taskFolders = yield* TaskFolders.TaskFolders;
      const removal = yield* taskFolders.remove({
        root: taskFolder.root,
        force: true,
        forget: true,
        projectCommands: "permitted",
        deleteBranch: branch,
        deleteBranchIn: createdBranchIn,
      });
      assert.deepEqual(removal.kept, []);
      assert.equal(yield* worktreeCount(project), 1);
      assert.equal(yield* worktreeCount(api), 1);
      assert.equal(yield* run(project, "rev-parse", branch), existing);
      assert.include(yield* run(api, "branch", "--list", branch), branch);
    }),
  ),
);

it.live("leaves a project's layout commands out for a request that may not run them", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const ran = path.join(tmp, "ran");
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: `echo create >> "${ran}" && mkdir -p "$HOBOTNICA_WORKTREE_PROJECT_PATH" && git -C "$HOBOTNICA_PROJECT_ROOT/api" worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_PROJECT_PATH/api"`,
            remove: `echo remove >> "${ran}"`,
          },
        }),
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api);
      yield* approveLayoutCommands;
      const taskFolders = yield* TaskFolders.TaskFolders;

      const refused = yield* taskFolders
        .createForProjectFolder(
          { cwd: shop, refName: "main", newRefName: "feature", path: null },
          { projectCommands: "request-not-permitted" },
        )
        .pipe(Effect.flip);
      assert.include(refused.detail, "not permitted to run");
      assert.isFalse(yield* fileSystem.exists(ran));
      assert.equal(yield* worktreeCount(api), 1);
      assert.equal(yield* run(api, "branch", "--list", "feature"), "");

      const { taskFolder } = yield* create("feature");
      assert.equal(yield* fileSystem.readFileString(ran), "create\n");
      // A missing checkout comes back plain, and the folder goes without the project's teardown.
      yield* fileSystem.remove(path.join(taskFolder.root, "api"), { recursive: true });
      yield* run(api, "worktree", "prune");
      yield* taskFolders.restore({
        taskFolder,
        branch: "feature",
        projectCommands: "request-not-permitted",
        recreate: (checkout) =>
          run(checkout.repositoryPath, "worktree", "add", "-q", checkout.worktreePath, "feature"),
      });
      assert.equal(yield* worktreeCount(api), 2);
      assert.isTrue(
        yield* taskFolders.removeIfTaskFolder({
          path: taskFolder.root,
          force: true,
          projectCommands: "request-not-permitted",
        }),
      );
      assert.equal(yield* fileSystem.readFileString(ran), "create\n");
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));
    }),
  ),
);

it.live(
  "removes what a failed layout command checked out, and refuses a checkout it cannot own",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const shop = path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        // Not chosen, so the thread's branch name is not moved past the `feature` it has.
        const web = yield* repository("shop/web");
        yield* run(web, "branch", "feature");
        state.workspaceRoot = shop;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const attempt = Effect.fnUntraced(function* (command: string) {
          yield* fileSystem.writeFileString(
            path.join(shop, "t3.json"),
            JSON.stringify({ worktreeLayout: { create: command } }),
          );
          yield* approveLayoutCommands;
          const plan = yield* taskFolders.plan({ projectId, repositories: [{ path: api }] });
          return yield* taskFolders
            .create({
              plan: plan!,
              branch: "feature",
              projectStart: { refName: "main", baseRefName: "main" },
              startFromOrigin: false,
              projectCommands: "permitted",
            })
            .pipe(Effect.flip);
        });

        yield* attempt(
          'mkdir -p "$HOBOTNICA_WORKTREE_PROJECT_PATH" && git -C "$HOBOTNICA_PROJECT_ROOT/api" worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_PROJECT_PATH/api" && exit 1',
        );
        assert.equal(yield* worktreeCount(api), 1);
        yield* run(api, "branch", "-D", "feature");

        // A clone has no worktree registration to remove, and no thread branch to rename.
        const refused = yield* attempt(
          'mkdir -p "$HOBOTNICA_WORKTREE_PROJECT_PATH" && git clone -q "$HOBOTNICA_PROJECT_ROOT/api" "$HOBOTNICA_WORKTREE_PROJECT_PATH/api"',
        );
        assert.include(refused.detail, "is not a Git worktree of");

        // The refused checkout's folder is deleted, so its registration must go too.
        const wrongBranch = yield* attempt(
          'mkdir -p "$HOBOTNICA_WORKTREE_PROJECT_PATH" && git -C "$HOBOTNICA_PROJECT_ROOT/api" worktree add -q -b other "$HOBOTNICA_WORKTREE_PROJECT_PATH/api"',
        );
        assert.include(wrongBranch.detail, "is not on the branch feature");
        assert.equal(yield* worktreeCount(api), 1);

        // A branch that was there before the command checked it out outlives the rollback.
        yield* attempt(
          'mkdir -p "$HOBOTNICA_WORKTREE_PROJECT_PATH" && git -C "$HOBOTNICA_PROJECT_ROOT/web" worktree add -q "$HOBOTNICA_WORKTREE_PROJECT_PATH/web" "$HOBOTNICA_WORKTREE_BRANCH" && exit 1',
        );
        assert.equal(yield* worktreeCount(web), 1);
        assert.deepEqual((yield* run(web, "branch", "--format=%(refname:short)")).split("\n"), [
          "feature",
          "main",
        ]);
      }),
    ),
);

// A project that is itself a linked worktree registers its worktrees in the repository it follows.
it.live.each([{ linked: false }, { linked: true }])(
  "runs the layout command of a project that tracks no other repository, linked worktree=$linked",
  ({ linked }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const origin = yield* repository(linked ? "origin" : "mono");
        const mono = path.join(tmp, "mono");
        if (linked) yield* run(origin, "worktree", "add", "-q", "-b", "dev", mono);
        yield* fileSystem.writeFileString(
          path.join(mono, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create:
                '(git worktree add -q "$HOBOTNICA_WORKTREE_PROJECT_PATH" "$HOBOTNICA_WORKTREE_BRANCH" 2>/dev/null || git worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_PROJECT_PATH") && touch "$HOBOTNICA_WORKTREE_PROJECT_PATH/prepared"',
            },
          }),
        );
        state.workspaceRoot = mono;
        state.trackedFolders = [];
        yield* approveLayoutCommands;

        const { taskFolder } = yield* create("feature");

        assert.isTrue(taskFolder.projectIsWorktree);
        assert.deepEqual(taskFolder.repositories, []);
        assert.equal(
          yield* run(taskFolder.projectPath, "symbolic-ref", "--short", "HEAD"),
          "feature",
        );
        const prepared = path.join(taskFolder.projectPath, "prepared");
        assert.isTrue(yield* fileSystem.exists(prepared));

        // A folder that went missing is rebuilt by the same command, not as a bare checkout.
        const taskFolders = yield* TaskFolders.TaskFolders;
        yield* fileSystem.remove(taskFolder.root, { recursive: true });
        yield* run(mono, "worktree", "prune");
        yield* taskFolders.restore({
          taskFolder,
          branch: "feature",
          projectCommands: "permitted",
          recreate: () => Effect.die("the layout command rebuilds the folder"),
        });
        assert.isTrue(yield* fileSystem.exists(prepared));

        yield* taskFolders.remove({
          root: taskFolder.root,
          force: true,
          forget: true,
          projectCommands: "permitted",
        });
        assert.equal(yield* worktreeCount(mono), linked ? 2 : 1);
      }),
    ),
);

it.live.each([true, false])(
  "checks the pinned commit when a custom layout uses it: %s",
  (usePinned) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, run, repository } = yield* fixture;
        const root = yield* repository("pinned");
        const pinnedCommit = yield* run(root, "rev-parse", "HEAD");
        const nextCommit = yield* run(
          root,
          "commit-tree",
          "HEAD^{tree}",
          "-p",
          pinnedCommit,
          "-m",
          "Advance main",
        );
        yield* run(root, "update-ref", "refs/heads/main", nextCommit, pinnedCommit);
        yield* fileSystem.writeFileString(
          path.join(root, "hobotnica.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `git worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_PROJECT_PATH" ${usePinned ? '"$HOBOTNICA_WORKTREE_BASE"' : "HEAD"}`,
            },
          }),
        );
        state.workspaceRoot = root;
        yield* approveLayoutCommands;
        const folders = yield* TaskFolders.TaskFolders;
        const plan = yield* folders.plan({ projectId });
        assert.isNotNull(plan);
        const created = folders.create({
          plan: plan!,
          branch: "feature",
          projectStart: { refName: pinnedCommit, baseRefName: "main", pinnedCommit },
          baseBranch: "main",
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        if (usePinned) {
          const { taskFolder } = yield* created;
          assert.equal(yield* run(taskFolder.projectPath, "rev-parse", "HEAD"), pinnedCommit);
        } else {
          assert.include((yield* Effect.flip(created)).detail, "must check out the pinned commit");
        }
      }),
    ),
);

it.live("starts each repository from the base branch where it has one", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* run(api, "checkout", "-b", "release");
      yield* run(api, "commit", "--allow-empty", "-m", "release work");
      yield* run(api, "checkout", "main");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, web);

      const { taskFolder } = yield* create("feature", undefined, "release");

      const head = (cwd: string, ref: string) => run(cwd, "rev-parse", ref);
      assert.equal(
        yield* head(path.join(taskFolder.root, "api"), "HEAD"),
        yield* head(api, "release"),
      );
      assert.equal(
        yield* head(path.join(taskFolder.root, "web"), "HEAD"),
        yield* head(web, "main"),
      );
      // A worktree an existing thread asks for starts its repositories from the chosen base too.
      const requested = yield* (yield* TaskFolders.TaskFolders).createForProjectFolder(
        { cwd: state.workspaceRoot, refName: "release", newRefName: "later", path: null },
        { projectCommands: "permitted" },
      );
      assert.equal(
        yield* head(path.join(requested!.worktree.path, "api"), "HEAD"),
        yield* head(api, "release"),
      );

      // `HEAD` is what a client sends for no base: the local default branch, unpushed work and
      // all, not the remote's last-fetched one.
      yield* run(tmp, "clone", "-q", "--bare", web, "web-origin.git");
      yield* run(web, "remote", "add", "origin", path.join(tmp, "web-origin.git"));
      yield* run(web, "fetch", "-q", "origin");
      yield* run(web, "remote", "set-head", "origin", "main");
      yield* run(web, "commit", "--allow-empty", "-m", "unpushed");
      const unset = yield* create("no-base", [{ path: web }], "HEAD");
      assert.equal(
        yield* head(path.join(unset.taskFolder.root, "web"), "HEAD"),
        yield* head(web, "main"),
      );
    }),
  ),
);

it.live("gives every repository one branch name when one of them already has it", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* run(web, "branch", "feature");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, web);

      const { taskFolder, branch } = yield* create("feature");

      assert.equal(branch, "feature-2");
      for (const repositoryWorktree of taskFolder.repositories) {
        assert.equal(
          yield* run(repositoryWorktree.worktreePath, "symbolic-ref", "--short", "HEAD"),
          "feature-2",
        );
      }
      assert.deepEqual((yield* run(api, "branch", "--format=%(refname:short)")).split("\n"), [
        "feature-2",
        "main",
      ]);

      const renamed = yield* (yield* TaskFolders.TaskFolders).renameBranch({
        root: taskFolder.root,
        oldBranch: "feature-2",
        // Taken in `web` only, so every checkout moves past it together.
        newBranch: "feature",
      });
      assert.equal(renamed.branch, "feature-2");
      yield* run(api, "branch", "fix-login");
      assert.deepEqual(
        yield* (yield* TaskFolders.TaskFolders).renameBranch({
          root: taskFolder.root,
          oldBranch: "feature-2",
          newBranch: "fix-login",
        }),
        { branch: "fix-login-2" },
      );
      assert.equal(
        yield* run(path.join(taskFolder.root, "web"), "symbolic-ref", "--short", "HEAD"),
        "fix-login-2",
      );
    }),
  ),
);

it.live("removes what it created when one repository fails", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const api = yield* repository("shop/api");
      // Git keeps its worktrees in a folder of this name, so none can be added here.
      const broken = yield* repository("shop/broken");
      yield* fileSystem.writeFileString(path.join(broken, ".git", "worktrees"), "");
      yield* fileSystem.writeFileString(path.join(tmp, "shop", "AGENTS.md"), "rules\n");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, broken);
      const config = yield* ServerConfig.ServerConfig;

      const error = yield* create("feature").pipe(Effect.flip);

      assert.include(String((error as { readonly detail?: string }).detail), "broken worktree");
      assert.equal(yield* worktreeCount(api), 1);
      assert.equal(yield* run(api, "branch", "--format=%(refname:short)"), "main");
      assert.deepEqual(yield* fileSystem.readDirectory(path.join(config.worktreesDir, "shop")), []);
      assert.deepEqual(yield* (yield* TaskFolderStore.TaskFolderStore).list, []);
      assert.isTrue(yield* fileSystem.exists(path.join(tmp, "shop", "AGENTS.md")));
    }),
  ),
);

it.live("selects every tracked repository up to eight and none beyond", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      // Outside the project folder, so the stored list alone says which are tracked.
      const folders = yield* Effect.forEach(
        Array.from({ length: 9 }, (_, index) => `repos/r${index}`),
        repository,
        { concurrency: 3 },
      );
      const plain = path.join(tmp, "shop", "notes");
      yield* fileSystem.makeDirectory(plain, { recursive: true });
      state.workspaceRoot = path.join(tmp, "shop");

      state.trackedFolders = tracked(plain);
      assert.isNull(yield* taskFolders.plan({ projectId }));
      // A named choice is refused, not dropped, when the project has no repository left.
      assert.include(
        (yield* taskFolders.plan({ projectId, repositories: [{ path: plain }] }).pipe(Effect.flip))
          .detail,
        "is not a Git repository",
      );

      state.trackedFolders = tracked(...folders.slice(0, 8), plain);
      assert.lengthOf((yield* taskFolders.plan({ projectId }))!.repositories, 8);

      state.trackedFolders = tracked(...folders, plain);
      assert.lengthOf((yield* taskFolders.plan({ projectId }))!.repositories, 0);
      const chosen = yield* taskFolders.plan({
        projectId,
        repositories: [{ path: folders[8]! }, { path: `${folders[8]!}${path.sep}` }],
      });
      assert.deepEqual(chosen?.repositories, [{ name: "r8", path: folders[8]! }]);
      assert.isFalse(chosen?.projectIsRepository);

      for (const [requested, detail] of [
        [path.join(tmp, "shop", "untracked"), "is not a tracked folder"],
        [plain, "is not a Git repository"],
      ] as const) {
        const error = yield* taskFolders
          .plan({ projectId, repositories: [{ path: requested }] })
          .pipe(Effect.flip);
        assert.include(error.detail, detail);
      }
    }),
  ),
);

it.live("adds a repository to an existing task folder on the thread's branch", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, isLink } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* fileSystem.makeDirectory(path.join(shop, "tools"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(shop, "taken"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(shop, "unborn"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(shop, "tools", "run.sh"), "#!/bin/sh\n");
      state.workspaceRoot = shop;
      const { taskFolder } = yield* create("feature", [{ path: api }]);
      const root = taskFolder.root;
      assert.isTrue(yield* isLink(path.join(root, "tools")));
      state.thread = { worktreePath: root, branch: "feature" };
      // `late` and `taken` become repositories only after the task folder exists.
      const late = yield* repository("shop/tools/late");
      const taken = yield* repository("shop/taken");

      state.trackedFolders = tracked(web, late, taken, path.join(shop, "unborn"));
      const add = (repositoryPath: string) =>
        taskFolders.addRepository({
          threadId,
          folderId: projectFolderId(projectId, repositoryPath),
          startFromOrigin: false,
        });
      state.thread = { ...state.thread!, activeRunId: RunId.make("run:active") };
      assert.include((yield* add(web).pipe(Effect.flip)).detail, "active turn");
      state.thread = { worktreePath: root, branch: "feature" };
      state.trackedFolders = state.trackedFolders.map((folder) =>
        folder.path === web ? { ...folder, discovered: true } : folder,
      );
      assert.include((yield* add(web).pipe(Effect.flip)).detail, "explicitly registered");
      state.trackedFolders = tracked(web, late, taken, path.join(shop, "unborn"));
      yield* run(web, "branch", "feature");
      assert.include((yield* add(web).pipe(Effect.flip)).detail, "already has a local branch");
      yield* run(web, "branch", "-D", "feature");
      const foreign = yield* repository("foreign");
      state.trackedFolders = [...state.trackedFolders, ...tracked(foreign)];
      assert.include((yield* add(foreign).pipe(Effect.flip)).detail, "layout anchor");
      const alias = path.join(shop, "alias");
      yield* fileSystem.symlink(web, alias);
      state.trackedFolders = [...state.trackedFolders, ...tracked(alias)];
      assert.include((yield* add(alias).pipe(Effect.flip)).detail, "symlink");
      const moduleSource = yield* repository("module-source");
      yield* run(
        web,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        moduleSource,
        "vendor/module",
      );
      const submodule = path.join(web, "vendor/module");
      yield* fileSystem.remove(path.join(web, ".gitmodules"));
      state.trackedFolders = [...state.trackedFolders, ...tracked(submodule)];
      assert.include((yield* add(submodule).pipe(Effect.flip)).detail, "is a submodule");
      const withWeb = yield* add(web);
      assert.deepEqual(
        withWeb.repositories.map((entry) => entry.worktreePath),
        [path.join(root, "api"), path.join(root, "web")],
      );
      assert.equal(
        yield* run(path.join(root, "web"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );

      // The link that stood for `tools` becomes a folder: the worktree, and links to the rest.
      state.onBranchListing = fileSystem.readLink(path.join(root, "tools")).pipe(
        Effect.orDie,
        Effect.tap((target) => Effect.sync(() => assert.equal(target, path.join(shop, "tools")))),
        Effect.asVoid,
      );
      yield* add(late);
      delete state.onBranchListing;
      assert.isFalse(yield* isLink(path.join(root, "tools")));
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "tools", "run.sh")),
        path.join(shop, "tools", "run.sh"),
      );
      assert.equal(
        yield* run(path.join(root, "tools", "late"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* run(late, "symbolic-ref", "--short", "HEAD"), "main");

      // The link to the original checkout is one this service made; a folder with files is not.
      yield* fileSystem.remove(path.join(root, "taken"));
      yield* fileSystem.makeDirectory(path.join(root, "taken"));
      yield* fileSystem.writeFileString(path.join(root, "taken", "draft.md"), "mine\n");
      for (const [repositoryPath, detail] of [
        [taken, "already holds files"],
        [web, "already has a worktree"],
        [path.join(shop, "nowhere"), "explicitly registered"],
      ] as const) {
        const error = yield* add(repositoryPath).pipe(Effect.flip);
        assert.include(error.detail, detail);
      }
      assert.lengthOf((yield* taskFolders.find(root))!.repositories, 3);

      // A repository with no commit gets no worktree, and the link it stood behind comes back.
      const unborn = path.join(shop, "unborn");
      yield* run(unborn, "init", "-b", "main");
      yield* add(unborn).pipe(Effect.flip);
      assert.equal(yield* fileSystem.readLink(path.join(root, "unborn")), unborn);

      // A copy of a checkout Git registered elsewhere is not the thread's worktree: it is not
      // restored over, nor resumed in.
      const webWorktree = path.join(root, "web");
      const moved = path.join(tmp, "web-moved");
      yield* run(web, "worktree", "move", webWorktree, moved);
      yield* fileSystem.copy(moved, webWorktree);
      const refused = yield* taskFolders
        .restore({
          taskFolder: (yield* taskFolders.find(root))!,
          branch: "feature",
          projectCommands: "permitted",
          recreate: () => Effect.die("an existing checkout is never recreated"),
        })
        .pipe(Effect.flip);
      assert.include(refused.detail, "is not a worktree of");
    }),
  ),
);

it.live("keeps a repository git will not remove and removes the rest", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository, worktreeCount } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* fileSystem.writeFileString(path.join(shop, "AGENTS.md"), "rules\n");
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api, web);
      const { taskFolder } = yield* create("feature");
      const root = taskFolder.root;
      yield* fileSystem.writeFileString(path.join(root, "api", "README.md"), "uncommitted\n");

      const first = yield* taskFolders.remove({
        root,
        force: false,
        forget: true,
        projectCommands: "permitted",
      });

      assert.deepEqual(first.removed, [path.join(root, "web")]);
      assert.deepEqual(
        first.kept.map((entry) => entry.path),
        [path.join(root, "api")],
      );
      assert.equal(
        yield* fileSystem.readFileString(path.join(root, "api", "README.md")),
        "uncommitted\n",
      );
      assert.equal(yield* worktreeCount(web), 1);
      // The folder stays, so the files it shares with the project stay reachable in it.
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "AGENTS.md")),
        path.join(shop, "AGENTS.md"),
      );
      // The record now lists only what is still on disk.
      assert.deepEqual(
        (yield* taskFolders.find(root))?.repositories.map((entry) => entry.repositoryPath),
        [api],
      );

      const second = yield* taskFolders.remove({
        root,
        force: true,
        forget: true,
        projectCommands: "permitted",
      });

      assert.deepEqual(second.kept, []);
      assert.isFalse(yield* fileSystem.exists(root));
      assert.isNull(yield* taskFolders.find(root));
      assert.equal(yield* worktreeCount(api), 1);
      // Links went; what they pointed at did not.
      assert.equal(yield* fileSystem.readFileString(path.join(shop, "AGENTS.md")), "rules\n");
    }),
  ),
);

it.live("restores a recorded repository the project stopped tracking as its worktree", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, isLink } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      state.workspaceRoot = shop;
      const { taskFolder } = yield* create("feature");
      const root = taskFolder.root;

      yield* fileSystem.remove(root, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["web"] }),
      );
      yield* (yield* TaskFolders.TaskFolders).restore({
        taskFolder,
        branch: "feature",
        projectCommands: "permitted",
        recreate: ({ repositoryPath, worktreePath }) =>
          run(repositoryPath, "worktree", "prune").pipe(
            Effect.andThen(run(repositoryPath, "worktree", "add", "-q", worktreePath, "feature")),
          ),
      });

      // A link there would be the original checkout, on its own branch.
      for (const repositoryPath of [api, web]) {
        const worktree = path.join(root, path.basename(repositoryPath));
        assert.isFalse(yield* isLink(worktree));
        assert.equal(yield* run(worktree, "symbolic-ref", "--short", "HEAD"), "feature");
      }
      assert.isTrue(yield* isLink(path.join(root, "t3.json")));
    }),
  ),
);

it.live("resumes once an excluded dependency's worktree is replaced by a clone", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository } = yield* fixture;
      const project = yield* repository("phoenix");
      const dependency = yield* repository("phoenix/deps/heroicons");
      state.workspaceRoot = project;
      const { taskFolder } = yield* create("feature");
      const clone = path.join(taskFolder.projectPath, "deps", "heroicons");
      yield* fileSystem.remove(clone, { recursive: true });
      yield* run(taskFolder.projectPath, "clone", "-q", "--local", dependency, clone);
      yield* fileSystem.writeFileString(
        path.join(project, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["deps"] }),
      );
      const taskFolders = yield* TaskFolders.TaskFolders;
      const restore = taskFolders.restore({
        taskFolder,
        branch: "feature",
        projectCommands: "permitted",
        recreate: () => Effect.die("nothing is missing"),
      });

      // Tracked by hand, the clone is still not the thread's worktree.
      state.trackedFolders = tracked(dependency);
      assert.include((yield* Effect.flip(restore)).detail, "is not a worktree of");

      state.trackedFolders = [];
      yield* restore;
      assert.equal(yield* run(clone, "rev-parse", "--git-dir"), ".git");
      assert.deepEqual((yield* taskFolders.find(taskFolder.root))?.repositories, []);
    }),
  ),
);

// A project whose `t3.json` lays its own folder out, with a marker file per command that ran.
const layoutProject = Effect.gen(function* () {
  const { fileSystem, path, tmp, run, repository } = yield* fixture;
  const project = yield* repository("project");
  const ran = (name: string) => fileSystem.exists(path.join(tmp, name));
  const writeLayout = (create: string, remove: string) =>
    fileSystem.writeFileString(
      path.join(project, "t3.json"),
      JSON.stringify({
        worktreeLayout: {
          // Restore runs it again, when the branch is already there.
          create: `touch "${path.join(tmp, create)}" && (git worktree add -q "$HOBOTNICA_WORKTREE_PROJECT_PATH" "$HOBOTNICA_WORKTREE_BRANCH" 2>/dev/null || git worktree add -q -b "$HOBOTNICA_WORKTREE_BRANCH" "$HOBOTNICA_WORKTREE_PROJECT_PATH")`,
          remove: `touch "${path.join(tmp, remove)}"`,
        },
      }),
    );
  const createFor = (
    branch: string,
    projectCommands: TaskFolders.ProjectCommandsNow = "permitted",
  ) =>
    Effect.flatMap(TaskFolders.TaskFolders, (taskFolders) =>
      taskFolders.createForProjectFolder(
        { cwd: project, refName: "main", newRefName: branch, path: null },
        { projectCommands },
      ),
    );
  const approved = Effect.flatMap(TaskFolders.TaskFolders, (taskFolders) =>
    taskFolders
      .layoutCommands(projectId)
      .pipe(Effect.map(({ commands }) => commands.map((command) => command.approved))),
  );
  return { fileSystem, path, run, project, ran, writeLayout, createFor, approved };
});

it.live("runs a project's layout command only once its exact text is approved", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { run, project, ran, writeLayout, createFor, approved } = yield* layoutProject;
      yield* writeLayout("create-1", "remove-1");
      state.workspaceRoot = project;

      const unapproved = yield* createFor("one").pipe(Effect.flip);
      assert.include(unapproved.detail, "nobody has approved as it is written now");
      assert.include(unapproved.detail, "Worktree layout in the project's settings");
      assert.isFalse(yield* ran("create-1"));
      assert.equal(yield* run(project, "branch", "--list", "one"), "");
      assert.deepEqual(yield* approved, [false, false]);

      yield* approveLayoutCommands;
      assert.deepEqual(yield* approved, [true, true]);
      assert.isNotNull(yield* createFor("one"));
      assert.isTrue(yield* ran("create-1"));

      // New text is a new command: the approval of the old one does not carry over.
      yield* writeLayout("create-2", "remove-2");
      assert.deepEqual(yield* approved, [false, false]);
      const changed = yield* createFor("two").pipe(Effect.flip);
      assert.include(changed.detail, "nobody has approved as it is written now");
      assert.isFalse(yield* ran("create-2"));

      // The old text coming back is the approved text again.
      yield* writeLayout("create-1", "remove-1");
      assert.deepEqual(yield* approved, [true, true]);
    }),
  ),
);

it.live("removes and restores a thread folder without layout commands nobody approved", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, run, project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create-1", "remove-1");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;
      const kept = yield* createFor("kept");
      const gone = yield* createFor("gone");
      const taskFolders = yield* TaskFolders.TaskFolders;
      const keptFolder = (yield* taskFolders.find(kept!.worktree.path))!;
      yield* writeLayout("create-2", "remove-2");

      // A missing checkout comes back plain.
      yield* fileSystem.remove(kept!.worktree.path, { recursive: true });
      yield* run(project, "worktree", "prune");
      yield* taskFolders.restore({
        taskFolder: keptFolder,
        branch: "kept",
        projectCommands: "permitted",
        recreate: (checkout) =>
          run(checkout.repositoryPath, "worktree", "add", "-q", checkout.worktreePath, "kept"),
      });
      assert.isFalse(yield* ran("create-2"));
      assert.equal(yield* run(kept!.worktree.path, "symbolic-ref", "--short", "HEAD"), "kept");

      // The folder goes, its checkouts with it, and the project's teardown stays unrun.
      assert.isTrue(
        yield* taskFolders.removeIfTaskFolder({
          path: gone!.worktree.path,
          force: true,
          projectCommands: "permitted",
        }),
      );
      assert.isFalse(yield* ran("remove-1"));
      assert.isFalse(yield* ran("remove-2"));
      assert.isFalse(yield* fileSystem.exists(gone!.worktree.path));

      // Approved as written now, both run again.
      yield* approveLayoutCommands;
      yield* fileSystem.remove(kept!.worktree.path, { recursive: true });
      yield* run(project, "worktree", "prune");
      yield* taskFolders.restore({
        taskFolder: keptFolder,
        branch: "kept",
        projectCommands: "permitted",
        recreate: () => Effect.die("the layout command rebuilds the folder"),
      });
      assert.isTrue(yield* ran("create-2"));
      yield* taskFolders.remove({
        root: keptFolder.root,
        force: true,
        forget: true,
        projectCommands: "permitted",
      });
      assert.isTrue(yield* ran("remove-2"));
    }),
  ),
);

it.live("leaves an approved layout command unrun for an agent below Full access", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create-1", "remove-1");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;

      const refused = yield* createFor("one", "agent-below-full-access").pipe(Effect.flip);
      assert.include(refused.detail, "only have run from a thread in Full access");
      assert.isFalse(yield* ran("create-1"));
    }),
  ),
);

it.live(
  "leaves the remove command unrun for a folder whose create command never started, when its record outlives the failed creation",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { project, ran, writeLayout, createFor } = yield* layoutProject;
        yield* writeLayout("create-1", "remove-1");
        state.workspaceRoot = project;
        yield* approveLayoutCommands;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;

        state.onForget = Effect.fail(
          new TaskFolderError({ operation: "read", detail: "Could not read task folders." }),
        );
        yield* createFor("one", "agent-below-full-access").pipe(Effect.flip);
        delete state.onForget;
        const [left] = yield* store.list;
        assert.isDefined(left);

        // Whoever cleans up after the failed creation may run the project's commands by now.
        yield* taskFolders.remove({
          root: left!.root,
          force: true,
          forget: true,
          projectCommands: "permitted",
        });
        assert.isFalse(yield* ran("remove-1"));
        assert.isFalse(yield* ran("create-1"));
      }),
    ),
);

/**
 * The first request's command holds the project's turn; `second` is cleared when it asks, then
 * waits, and `meanwhile` runs during that wait. The second request's outcome.
 */
const afterWaitingItsTurn = <A, E, R, E1, E2, R2>(
  state: TaskFoldersTestState,
  first: Effect.Effect<unknown, E1, R>,
  second: Effect.Effect<A, E, R>,
  meanwhile: Effect.Effect<unknown, E2, R2>,
) =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<void>();
    const approvalRead = yield* Queue.unbounded<void>();
    const finish = yield* Deferred.make<void>();
    state.onLayoutCommand = Queue.offer(started, undefined).pipe(
      Effect.andThen(Deferred.await(finish)),
    );
    state.onApprovalRead = Queue.offer(approvalRead, undefined);

    const holding = yield* first.pipe(Effect.forkScoped);
    yield* Queue.take(started);
    yield* Queue.clear(approvalRead);
    const waiting = yield* second.pipe(Effect.forkScoped);
    yield* Queue.take(approvalRead);
    yield* meanwhile;
    yield* Deferred.succeed(finish, undefined);

    assert.isNotNull(yield* Fiber.join(holding));
    return yield* Fiber.await(waiting);
  });

it.live(
  "leaves a layout command unrun when its approval is withdrawn while it waits its turn",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { run, project, ran, writeLayout, createFor } = yield* layoutProject;
        yield* writeLayout("create-1", "remove-1");
        state.workspaceRoot = project;
        yield* approveLayoutCommands;

        const second = yield* afterWaitingItsTurn(
          state,
          createFor("one"),
          createFor("two"),
          revokeCreateCommand,
        );

        const refused = yield* Effect.flip(second);
        assert.include(refused.detail, "nobody has approved as it is written now");
        // Only the first one's command ran: the second made no branch.
        assert.equal(yield* run(project, "branch", "--list", "two"), "");
        // Nothing was laid out for the second, so the project's teardown has nothing to undo.
        assert.isFalse(yield* ran("remove-1"));
      }),
    ),
);

it.live(
  "leaves a layout command unrun when the thread that asked leaves Full access while it waits its turn",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { run, project, writeLayout, createFor } = yield* layoutProject;
        yield* writeLayout("create-1", "remove-1");
        state.workspaceRoot = project;
        yield* approveLayoutCommands;
        let asker: TaskFolders.ProjectCommands = "permitted";

        const second = yield* afterWaitingItsTurn(
          state,
          createFor("one"),
          createFor(
            "two",
            Effect.sync(() => asker),
          ),
          Effect.sync(() => {
            asker = "agent-below-full-access";
          }),
        );

        const refused = yield* Effect.flip(second);
        assert.include(refused.detail, "only have run from a thread in Full access");
        assert.equal(yield* run(project, "branch", "--list", "two"), "");
      }),
    ),
);

it.live(
  "keeps a branch that appeared while a layout command waited its turn when the command fails",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, run, project, createFor } = yield* layoutProject;
        // Lays out the first request's folder and fails for any other branch.
        yield* fileSystem.writeFileString(
          path.join(project, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `[ "$HOBOTNICA_WORKTREE_BRANCH" = one ] && git worktree add -q -b one "$HOBOTNICA_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        state.workspaceRoot = project;
        yield* approveLayoutCommands;

        const second = yield* afterWaitingItsTurn(
          state,
          createFor("one"),
          createFor("two"),
          run(project, "branch", "two"),
        );

        const failed = yield* Effect.flip(second);
        assert.include(failed.detail, "worktree layout command failed");
        assert.include(yield* run(project, "branch", "--list", "two"), "two");
      }),
    ),
);

it.live("keeps an external branch created after a failing layout command starts", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, project, createFor } = yield* layoutProject;
      yield* fileSystem.writeFileString(
        path.join(project, "t3.json"),
        JSON.stringify({ worktreeLayout: { create: "exit 1" } }),
      );
      state.workspaceRoot = project;
      yield* approveLayoutCommands;
      const entered = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      state.onLayoutCommand = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(proceed)),
      );

      const attempt = yield* createFor("feature").pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* run(project, "branch", "feature");
      const external = yield* run(project, "rev-parse", "feature");
      yield* Deferred.succeed(proceed, undefined);
      assert.include((yield* Fiber.join(attempt)).detail, "worktree layout command failed");
      assert.equal(yield* run(project, "rev-parse", "feature"), external);
    }),
  ),
);

it.live("deletes only branches still at their original commit when creation rolls back", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository, worktreeCount } = yield* fixture;
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      const initial = yield* run(api, "rev-parse", "HEAD");
      yield* run(api, "commit", "--allow-empty", "-m", "External commit");
      const moved = yield* run(api, "rev-parse", "HEAD");
      yield* run(api, "reset", "--hard", initial);
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, web);
      const taskFolders = yield* TaskFolders.TaskFolders;
      const plan = (yield* taskFolders.plan({ projectId }))!;

      const result = yield* taskFolders
        .create({
          plan,
          branch: "feature",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
          onRepository: ({ done, total }) =>
            done === total
              ? run(api, "update-ref", "refs/heads/feature", moved, initial).pipe(
                  Effect.orDie,
                  Effect.andThen(Effect.die("abort creation")),
                )
              : Effect.void,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      assert.equal(yield* run(api, "rev-parse", "feature"), moved);
      assert.equal(yield* run(web, "branch", "--list", "feature"), "");
      assert.equal(yield* worktreeCount(api), 1);
      assert.equal(yield* worktreeCount(web), 1);
    }),
  ),
);

it.live("loads worktreeLayout from hobotnica.json with precedence over t3.json", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, repository } = yield* fixture;
      const project = yield* repository("project");
      state.workspaceRoot = project;
      const taskFolders = yield* TaskFolders.TaskFolders;

      yield* fileSystem.writeFileString(
        path.join(project, "t3.json"),
        JSON.stringify({ worktreeLayout: { create: "echo legacy" } }),
      );
      assert.deepEqual(yield* taskFolders.layoutCommands(projectId), {
        commands: [{ kind: "create", command: "echo legacy", approved: false }],
      });

      yield* fileSystem.writeFileString(
        path.join(project, "hobotnica.json"),
        JSON.stringify({ worktreeLayout: { create: "echo hobotnica" } }),
      );
      assert.deepEqual(yield* taskFolders.layoutCommands(projectId), {
        commands: [{ kind: "create", command: "echo hobotnica", approved: false }],
      });

      yield* fileSystem.writeFileString(path.join(project, "hobotnica.json"), JSON.stringify({}));
      assert.deepEqual(yield* taskFolders.layoutCommands(projectId), { commands: [] });
    }),
  ),
);

it.live.each([false, true])(
  "proves each checkout before merged removal (tracked repository: %s)",
  (multi) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, repository, run } = yield* fixture;
        const folders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;
        const project = yield* repository("project");
        const trackedRepo = multi ? yield* repository("project/services/tracked") : null;
        state.workspaceRoot = project;
        state.trackedFolders = trackedRepo === null ? [] : tracked(trackedRepo);
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        const {
          taskFolder: { projectPath: worktreePath, repositories },
        } = yield* folders.create({
          plan,
          branch: "merged",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        state.thread = { worktreePath, branch: "merged" };
        const recorded = yield* store.findContaining(worktreePath);
        assert.equal(recorded?.primary?.createdBranch?.name, "merged");
        assert.equal(recorded?.primary?.integrationRef, "refs/heads/main");
        if (trackedRepo !== null)
          assert.equal(recorded?.tracked?.[trackedRepo]?.createdBranch?.name, "merged");
        const target = repositories[0]?.worktreePath ?? worktreePath;
        const dirty = path.join(target, "node_modules");
        yield* fileSystem.makeDirectory(dirty);
        yield* fileSystem.writeFileString(path.join(dirty, "keep-me"), "untracked");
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
          (yield* withVerificationReservation(
            fileSystem,
            path,
            path.dirname(worktreePath),
            cleanup(),
          )).checkouts[0]?.reason,
          "busy",
        );
        if (multi) {
          assert.equal((yield* withWorkspaceLease(target, cleanup())).checkouts[0]?.reason, "busy");
          assert.isTrue(yield* fileSystem.exists(worktreePath));
          assert.isTrue(yield* fileSystem.exists(target));
        }
        const refused = yield* cleanup();
        assert.isTrue(refused.checkouts.every(({ status }) => status === "kept"));
        assert.isFalse(fenced);
        assert.isTrue(yield* fileSystem.exists(worktreePath));
        yield* fileSystem.remove(dirty, { recursive: true });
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

it.live(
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
            startFromOrigin: false,
            projectCommands: "permitted",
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

it.live.each(["unreadable cwd", "another UID", "vanished", "non-Linux"] as const)(
  "verifies process quiescence before removal (%s)",
  (scenario) =>
    withState(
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
            startFromOrigin: false,
            projectCommands: "permitted",
          });
          state.thread = { worktreePath, branch: "merged" };
          const cleanup = yield* folders
            .cleanupMerged({
              threadId,
              projectId,
              worktreePath,
              branch: "merged",
              deleteBranch: false,
              authorize: Effect.void,
              record: (worktreeCleanupState) =>
                Effect.sync(() => {
                  state.thread = { ...state.thread!, worktreeCleanupState };
                }),
            })
            .pipe(Effect.provideService(HostProcess.UserId, 123));
          if (scenario === "unreadable cwd" || scenario === "non-Linux") {
            assert.equal(cleanup.checkouts[0]?.status, "kept");
            assert.include(
              cleanup.checkouts[0]?.reason ?? "",
              scenario === "non-Linux"
                ? "unavailable on this platform"
                : "Could not verify process quiescence",
            );
            assert.isUndefined(state.thread.worktreeCleanupState);
            assert.isTrue(yield* fileSystem.exists(worktreePath));
          } else {
            assert.equal(cleanup.checkouts[0]?.status, "removed", JSON.stringify(cleanup));
          }
        }),
      undefined,
      {
        platform: scenario === "non-Linux" ? "darwin" : "linux",
        fileSystem: (fs) =>
          FileSystem.FileSystem.of({
            ...fs,
            readDirectory: (target, options) =>
              target === "/proc" ? Effect.succeed(["42"]) : fs.readDirectory(target, options),
            stat: (target) =>
              target === "/proc/42"
                ? fs.stat("/proc").pipe(
                    Effect.map((info) => ({
                      ...info,
                      uid: Option.some(scenario === "another UID" ? 456 : 123),
                    })),
                  )
                : fs.stat(target),
            readLink: (target) =>
              target === "/proc/42/cwd"
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: scenario === "vanished" ? "Unknown" : "PermissionDenied",
                      module: "FileSystem",
                      method: "readLink",
                      ...(scenario === "vanished" ? { cause: { code: "ESRCH" } } : {}),
                    }),
                  )
                : fs.readLink(target),
          }),
      },
    ),
);

it.live(
  "preserves checkout proofs through restore and resumes partial cleanup after reopening SQLite",
  () =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository, run } = yield* fixture;
      const config = yield* ServerConfig.ServerConfig;
      const project = yield* repository("project");
      const keptSource = yield* repository("project/keep");
      const staleSource = yield* repository("project/stale");
      const branch = "cold-restart";
      const reservationPath = path.join(config.worktreesDir, "project", branch);
      const state: TaskFoldersTestState = {
        workspaceRoot: project,
        trackedFolders: tracked(keptSource, staleSource),
        thread: null,
      };
      const db = SqlitePersistence.layerFromPath(path.join(tmp, "state.sqlite"));
      const services = () =>
        layerTaskFoldersWithGit(state, undefined, {
          persistence: db,
          liveProjections: true,
        });
      const input = {
        threadId,
        projectId,
        worktreePath: reservationPath,
        branch,
        deleteBranch: true,
        authorize: Effect.void,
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
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        assert.equal(taskFolder.projectPath, input.worktreePath);
        const before = (yield* store.findContaining(taskFolder.root))!;
        const stale = taskFolder.repositories.find(
          ({ repositoryPath }) => repositoryPath === staleSource,
        )!;
        yield* run(staleSource, "worktree", "remove", stale.worktreePath);
        yield* run(staleSource, "clone", "--quiet", staleSource, stale.worktreePath);
        yield* fileSystem.writeFileString(
          path.join(project, "hobotnica.json"),
          '{"ignoreRepositories":["stale"]}',
        );
        state.trackedFolders = tracked(keptSource);
        yield* folders.restore({
          taskFolder: (yield* folders.find(taskFolder.root))!,
          branch,
          projectCommands: "permitted",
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
        // The package manager's clone belongs to it. Remove the fixture clone before testing cleanup.
        yield* fileSystem.remove(stale.worktreePath, { recursive: true });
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
        assert.deepEqual(after.tracked, { [keptSource]: beforeRestore.tracked?.[keptSource] });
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

it.live(
  "preserves recorded branch removals on resume and refuses to delete a recreated branch",
  () =>
    Effect.gen(function* () {
      const { path, tmp, repository, run } = yield* fixture;
      const project = yield* repository("project");
      const trackedSource = yield* repository("project/lib");
      const branch = "feature/recreated-ref";
      const state: TaskFoldersTestState = {
        workspaceRoot: project,
        trackedFolders: tracked(trackedSource),
        thread: null,
      };
      const db = SqlitePersistence.layerFromPath(path.join(tmp, "recreated.sqlite"));
      const services = () =>
        layerTaskFoldersWithGit(state, undefined, {
          persistence: db,
        });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const plan = (yield* folders.plan({ projectId, forceTaskFolder: true }))!;
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        state.thread = { worktreePath: taskFolder.projectPath, branch };
        const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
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
