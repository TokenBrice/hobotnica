// @effect-diagnostics nodeBuiltinImport:off -- readdir reports entry types, sparing a stat per file.
import * as NodeFSP from "node:fs/promises";

import {
  type GitCommandError,
  type ProjectId,
  TaskFolderError,
  type ThreadId,
  type WorktreeCleanupOutcome,
  type WorktreeCleanupState,
  type WorktreeMcpCleanupResult,
} from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveWorktreeCleanup } from "@hobotnica/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { listWorktreeSharers, shellBlocksCleanup } from "../orchestration-v2/worktreeSharers.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { RemoveEmptyDirectoryError } from "../vcs/removeEmptyDirectory.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./pathContainment.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import {
  canonicalWorkspacePath,
  tryWorkspaceCleanupReservation,
  tryWorkspaceLeases,
  workspaceRootsOverlap,
} from "./workspaceLease.ts";
import { failureDetail, makeCheckWorkspaceProcesses } from "./workspaceProcesses.ts";

// Ignored output that installs, builds and tests recreate. Any other ignored path may be the only
// copy of something, such as an .env file or a local database, so it keeps the checkout.
const GENERATED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  ".pnpm-store",
  "dist",
  "build",
  "target",
  "coverage",
  ".turbo",
  ".vite",
  ".vite-plus",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".parcel-cache",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);
/** Generated folders whose own name says too little, by their path in the checkout. */
const GENERATED_PATHS: ReadonlySet<string> = new Set([".vite-hooks/_", ".husky/_"]);
const GENERATED_FILE = /^(?:\.hobotnica\/setup-[^/]+|(?:.*\/)?(?:[^/]*\.tsbuildinfo|\.DS_Store))$/u;

export type CleanupMerged = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string;
  readonly branch: string;
  readonly deleteBranch: boolean;
  readonly previous?: WorktreeCleanupState;
  readonly authorize: Effect.Effect<void, TaskFolderError>;
  /** Runs for each subagent sharing the checkout, before the fence and before every removal. */
  readonly checkSharer: (threadId: ThreadId) => Effect.Effect<void, TaskFolderError>;
  /** Fences the thread (and sharers when `retireSharers` is true), or fails while busy. */
  readonly record: (
    state: WorktreeCleanupState,
    options?: { readonly retireSharers?: boolean },
  ) => Effect.Effect<void, TaskFolderError>;
}) => Effect.Effect<WorktreeMcpCleanupResult, TaskFolderError>;

/** The Git and folder helpers `TaskFolders` shares with its own create and remove. */
interface CleanupHelpers {
  readonly commonGitDir: (repositoryPath: string) => Effect.Effect<string>;
  readonly depth: (target: string) => number;
  readonly fail: (
    operation: TaskFolderError["operation"],
    prefix: string,
  ) => (cause: unknown) => TaskFolderError;
  readonly integrationRef: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | undefined, GitCommandError>;
  readonly linkedGitDir: (checkout: {
    readonly worktreePath: string;
    readonly repositoryPath: string;
  }) => Effect.Effect<string | null>;
  readonly readProject: (
    operation: TaskFolderError["operation"],
    projectId: ProjectId,
  ) => Effect.Effect<{ readonly workspaceRoot: string }, TaskFolderError>;
  readonly refreshIntegrationRef: (cwd: string) => Effect.Effect<void>;
  readonly removeLinks: (
    target: string,
  ) => Effect.Effect<boolean, PlatformError.PlatformError | RemoveEmptyDirectoryError>;
}

export const makeCleanupMerged = Effect.fnUntraced(function* ({
  commonGitDir,
  depth,
  fail,
  integrationRef,
  linkedGitDir,
  readProject,
  refreshIntegrationRef,
  removeLinks,
}: CleanupHelpers) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* TaskFolderStore.TaskFolderStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const checkWorkspaceProcesses = yield* makeCheckWorkspaceProcesses;

  const cleanupMerged: CleanupMerged = Effect.fn("TaskFolders.cleanupMerged")(
    function* (input) {
      const { threadId, worktreePath, branch, projectId, record, authorize, checkSharer } = input;
      const initial = yield* store.findContaining(worktreePath);
      const root = initial?.root ?? input.previous?.root ?? worktreePath;
      let observed: Pick<WorktreeCleanupState, "checkouts" | "branches"> | undefined =
        input.previous;
      const kept = (reason: string, paths = [worktreePath]) => {
        const retain = (outcomes: ReadonlyArray<WorktreeCleanupOutcome> = []) => [
          ...outcomes.filter(({ status }) => status !== "kept"),
          ...paths
            .filter(
              (path) => !outcomes.some((entry) => entry.path === path && entry.status !== "kept"),
            )
            .map((path): WorktreeCleanupOutcome => ({ path, status: "kept", reason })),
        ];
        return { checkouts: retain(observed?.checkouts), branches: retain(observed?.branches) };
      };
      const refuse = (detail: string) => new TaskFolderError({ operation: "remove", detail });
      const checkoutPaths = [
        worktreePath,
        ...(initial?.repositories.map(({ worktreePath }) => worktreePath) ?? []),
      ];
      let pending = input.previous?.status === "pending";
      const operation = Effect.gen(function* () {
        yield* authorize;
        const thread = yield* projections.getThreadShell(threadId);
        if (
          thread === null ||
          thread.worktreePath !== worktreePath ||
          thread.branch !== branch ||
          thread.projectId !== projectId
        )
          return kept("The child workspace changed.");
        const previous = thread.worktreeCleanupState;
        pending = previous?.status === "pending";
        observed = previous;
        if (previous?.status === "completed") {
          const replay = (outcome: WorktreeCleanupOutcome): WorktreeCleanupOutcome =>
            outcome.status === "removed" ? { ...outcome, status: "already_removed" } : outcome;
          return {
            checkouts: previous.checkouts.map(replay),
            branches: previous.branches.map(replay),
          };
        }
        if (previous?.status === "pending" && previous.deleteBranch !== input.deleteBranch)
          return kept("Pending cleanup uses a different deleteBranch setting.");
        const folder = yield* store.findContaining(worktreePath);
        if (
          (folder?.root ?? previous?.root ?? worktreePath) !== root ||
          (folder !== null &&
            (folder.projectId !== projectId ||
              folder.projectPath !== worktreePath ||
              folder.repositories.length + 1 !== checkoutPaths.length ||
              folder.repositories.some(
                ({ worktreePath }, i) => worktreePath !== checkoutPaths[i + 1],
              )))
        )
          return kept("The task folder changed.");
        const project = yield* readProject("remove", projectId);
        const canonicalRoot = yield* assertNotStockT3Home(root);
        const managed = managedWorktreesDirectories(
          yield* settings.getSettings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        );
        let owned = false;
        for (const directory of managed) {
          const resolved = yield* fileSystem.realPath(directory).pipe(Effect.option);
          if (Option.isNone(resolved) || isFilesystemRoot(resolved.value, path)) continue;
          if (isWithinRoot(path, resolved.value, canonicalRoot))
            return kept("The checkout contains a managed worktrees directory.");
          if (isWithinRoot(path, canonicalRoot, resolved.value)) owned = true;
        }
        if (!owned || (folder !== null && canonicalRoot !== folder.realRoot))
          return kept("The checkout is outside managed worktrees.");

        const lstat = (target: string) =>
          fileSystem.lstat(target).pipe(
            Effect.asSome,
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
          );
        const confined = Effect.fnUntraced(function* (target: string) {
          if (path.resolve(target) !== target || !isWithinRoot(path, target, root)) return false;
          const expected = path.resolve(canonicalRoot, path.relative(root, target));
          const real = yield* assertNotStockT3Home(target);
          if (expected !== real) return false;
          for (let candidate = target; ; candidate = path.dirname(candidate)) {
            const entry = yield* lstat(candidate);
            if (Option.isSome(entry) && entry.value.type !== "Directory") return false;
            if (candidate === root) return true;
          }
        });
        if (!(yield* confined(root)) || !(yield* confined(worktreePath)))
          return kept("The task folder has an unsafe path.");
        const readSharers = listWorktreeSharers(projections, { id: threadId, worktreePath });
        let fenced = false;
        const checkBindings = Effect.gen(function* () {
          // Read before the bindings: a thread that joins in between is refused as unknown.
          const sharers = new Map(
            (yield* readSharers).sharers.map(({ shell }) => [shell.id, shell]),
          );
          const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
          for (const binding of bindings) {
            if (
              binding.threadId === threadId ||
              !workspaceRootsOverlap(
                path,
                [canonicalRoot],
                [yield* assertNotStockT3Home(binding.worktreePath)],
              )
            )
              continue;
            const sharer = sharers.get(binding.threadId);
            if (sharer === undefined) return yield* refuse("Another thread binds this worktree.");
            // The fence covered every sharer, so one without it joined later and can still start.
            if (sharer.worktreeCleanupState === undefined && (fenced || shellBlocksCleanup(sharer)))
              return yield* refuse(
                `Subagent ${sharer.id} shares this worktree and still has active or pending work.`,
              );
            yield* checkSharer(sharer.id);
          }
          for (const row of yield* projects.listShells()) {
            if (
              workspaceRootsOverlap(
                path,
                [canonicalRoot],
                [yield* assertNotStockT3Home(row.workspaceRoot)],
              )
            )
              return yield* refuse("The task folder overlaps a project checkout.");
          }
        });
        const checkProcesses = checkWorkspaceProcesses(canonicalRoot);
        yield* checkBindings;
        yield* checkProcesses;

        let state: WorktreeCleanupState = previous ?? {
          status: "pending",
          root,
          deleteBranch: input.deleteBranch,
          checkouts: [],
          branches: [],
        };
        if (state.reconciled === true) {
          if (Option.isSome(yield* lstat(root)))
            return kept("A path appeared at the reconciled task folder.");
          if (folder !== null) yield* store.remove(root);
          yield* record({ ...state, status: "completed" });
          pending = false;
          return { checkouts: state.checkouts, branches: state.branches };
        }

        const command = Effect.fnUntraced(function* (
          cwd: string,
          args: ReadonlyArray<string>,
          allowNonZeroExit = false,
          validateStdoutRecord?: GitVcsDriver.ExecuteGitInput["validateStdoutRecord"],
        ) {
          const result = yield* git.execute({
            ...(validateStdoutRecord ? { validateStdoutRecord } : {}),
            operation: "TaskFolders.cleanupMerged",
            cwd,
            args: [
              "--no-replace-objects",
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "core.fsmonitor=false",
              ...args,
            ],
            env: { GIT_OPTIONAL_LOCKS: "0" },
            allowNonZeroExit,
          });
          if (result.stdoutTruncated || result.stderrTruncated)
            return yield* refuse("Git output was truncated.");
          return result;
        });
        const checkoutList = [
          ...(folder?.repositories ?? []).map((entry) => ({
            ...entry,
            proof: folder?.tracked?.[entry.repositoryPath],
          })),
          ...(folder?.projectIsWorktree === false
            ? []
            : [
                {
                  repositoryPath: folder?.projectRoot ?? project.workspaceRoot,
                  worktreePath,
                  proof: folder?.primary,
                },
              ]),
        ].toSorted((a, b) => depth(b.worktreePath) - depth(a.worktreePath));
        const paths = checkoutList.map((entry) => entry.worktreePath);
        const branchRef = `refs/heads/${branch}`;
        const { worktreeKeepWhen } = resolveWorktreeCleanup(yield* settings.getSettings, projectId);
        const parentId = thread.lineage.parentThreadId ?? thread.launchedByThreadId ?? null;
        const parent = parentId === null ? null : yield* projections.getThreadShell(parentId);
        const parentRef =
          parent === null || parent.branch === null || parent.projectId !== projectId
            ? undefined
            : `refs/heads/${parent.branch}`;
        const refreshed = new Set<string>();
        /**
         * Whether merging `head` into `tip` changes nothing. Patch IDs ignore whitespace and still
         * match a commit that was reverted later, so a patch match alone does not prove the work is
         * there. Attributes and merge defaults are neutralized: a `merge=ours` driver would hide a
         * difference.
         */
        const mergesToNothing = Effect.fnUntraced(function* (
          source: string,
          tip: string,
          head: string,
        ) {
          const emptyTree = yield* command(source, ["hash-object", "-t", "tree", "/dev/null"]);
          const tipTree = yield* command(source, ["rev-parse", "--verify", `${tip}^{tree}`]);
          const merged = yield* command(
            source,
            [
              `--attr-source=${emptyTree.stdout.trim()}`,
              "-c",
              "core.attributesFile=/dev/null",
              "-c",
              "merge.default=text",
              "-c",
              "merge.renormalize=false",
              "merge-tree",
              "--write-tree",
              "--no-messages",
              "--name-only",
              tip,
              head,
            ],
            true,
          );
          return merged.exitCode === 0 && merged.stdout.trim() === tipTree.stdout.trim();
        });
        /**
         * Whether `ref` holds the work at `head`: as an ancestor, commit by commit under other IDs
         * (rebase, cherry-pick), or as one commit with the branch's whole diff (squash merge). Work
         * under other IDs must also still be in the tree at `ref`.
         */
        const holdsWork = Effect.fnUntraced(function* (source: string, ref: string, head: string) {
          const resolved = yield* command(
            source,
            ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
            true,
          );
          if (resolved.exitCode !== 0) return false;
          const tip = resolved.stdout.trim();
          const ancestor = yield* command(source, ["merge-base", "--is-ancestor", head, tip], true);
          if (ancestor.exitCode === 0) return true;
          const mergeBase = yield* command(source, ["merge-base", tip, head], true);
          if (mergeBase.exitCode !== 0) return false;
          const base = mergeBase.stdout.trim();
          const landed = Effect.fnUntraced(function* (commit: string) {
            const { stdout } = yield* command(source, ["cherry", tip, commit]);
            const lines = stdout.split("\n").filter(Boolean);
            return lines.length > 0 && lines.every((line) => line.startsWith("- "));
          });
          // `git cherry` skips merge commits, which can hold work of their own.
          const merges = yield* command(source, [
            "rev-list",
            "--merges",
            "--max-count=1",
            head,
            `^${tip}`,
          ]);
          if (merges.stdout.trim() === "" && (yield* landed(head)))
            return yield* mergesToNothing(source, tip, head);
          const unchanged = yield* command(source, ["diff-tree", "--quiet", base, head], true);
          if (unchanged.exitCode !== 1) return false;
          // An unreferenced commit with the branch's combined diff, for Git to compare and later prune.
          const squashed = yield* command(source, [
            "-c",
            "user.name=Hobotnica",
            "-c",
            "user.email=hobotnica@localhost",
            "commit-tree",
            `${head}^{tree}`,
            "-p",
            base,
            "-m",
            "squash probe",
          ]);
          return (
            (yield* landed(squashed.stdout.trim())) && (yield* mergesToNothing(source, tip, head))
          );
        });
        const integrationRefs = Effect.fnUntraced(function* (
          source: string,
          recorded: string | undefined,
        ) {
          const local = yield* git.currentBranch(source);
          return [
            ...new Set([
              recorded,
              yield* integrationRef(source, branch),
              parentRef,
              local === null ? undefined : `refs/heads/${local}`,
            ]),
          ].filter(
            (ref): ref is string =>
              ref !== undefined &&
              ref.startsWith("refs/") &&
              ref !== branchRef &&
              !(
                ref.startsWith("refs/remotes/") &&
                ref.slice("refs/remotes/".length).replace(/^[^/]+\//u, "") === branch
              ),
          );
        });
        /** Refuses a folder that holds another repository, which Git never reports when ignored. */
        const refuseNestedRepository = Effect.fnUntraced(function* (folder: string) {
          const queue = [folder];
          while (queue.length > 0) {
            const found = yield* Effect.forEach(
              queue.splice(-16),
              (directory) =>
                Effect.tryPromise({
                  try: () => NodeFSP.readdir(directory, { withFileTypes: true }),
                  catch: fail("remove", `Could not inspect ${directory}`),
                }).pipe(Effect.map((entries) => ({ directory, entries }))),
              { concurrency: 16 },
            );
            for (const { directory, entries } of found) {
              const names = new Set(entries.map(({ name }) => name.toLowerCase()));
              if (
                names.has(".git") ||
                (names.has("head") && names.has("objects") && names.has("refs"))
              )
                return yield* refuse(`The checkout contains another repository: ${directory}`);
              for (const entry of entries)
                if (entry.isDirectory()) queue.push(path.join(directory, entry.name));
            }
          }
        });
        /** Refuses an ignored path that removal would delete, unless setup or a build makes it again. */
        const inspectIgnored = Effect.fnUntraced(function* visit(
          target: string,
          ignored: string,
          children: ReadonlyArray<string>,
        ): Effect.fn.Return<void, TaskFolderError | PlatformError.PlatformError> {
          if (children.some((child) => isWithinRoot(path, ignored, child))) return;
          const info = yield* lstat(ignored);
          if (Option.isNone(info)) return;
          const { type } = info.value;
          const relative = path.relative(target, ignored);
          const name = path.basename(ignored);
          const keepsAll = worktreeKeepWhen === "any-local-files";
          if (
            type === "Directory" &&
            (children.some((child) => isWithinRoot(path, child, ignored)) ||
              (relative === ".hobotnica" && !keepsAll))
          ) {
            for (const entry of yield* fileSystem.readDirectory(ignored))
              yield* visit(target, path.join(ignored, entry), children);
            return;
          }
          const generatedFolder = keepsAll
            ? name === "node_modules"
            : GENERATED_DIRECTORIES.has(name) || GENERATED_PATHS.has(relative);
          if (type === "Directory" && generatedFolder)
            return yield* refuseNestedRepository(ignored);
          // Removing a link leaves what it points to.
          if (type === "SymbolicLink" && (generatedFolder || (relative === ".repos" && !keepsAll)))
            return;
          if (type === "File" && !keepsAll && GENERATED_FILE.test(relative)) return;
          return yield* refuse(`The checkout has ignored files: ${ignored}`);
        });
        const inspect = Effect.fnUntraced(function* (entry: (typeof checkoutList)[number]) {
          const { worktreePath: target, repositoryPath: source, proof } = entry;
          if (!(yield* confined(target))) return yield* refuse(`Unsafe checkout path: ${target}`);
          const topLevel = (yield* command(source, [
            "rev-parse",
            "--show-toplevel",
          ])).stdout.replace(/\n$/u, "");
          const realSource = yield* fileSystem.realPath(topLevel);
          if (
            workspaceRootsOverlap(path, [canonicalRoot], [yield* assertNotStockT3Home(realSource)])
          )
            return yield* refuse(`The source repository overlaps the checkout: ${source}`);
          const expected = path.resolve(canonicalRoot, path.relative(root, target));
          const { stdout } = yield* command(source, ["worktree", "list", "--porcelain", "-z"]);
          const registrations = stdout.split("\0\0").map((record) => record.split("\0"));
          if (
            !registrations.some(
              ([line]) => line === `worktree ${realSource}` || line === `worktree ${topLevel}`,
            )
          )
            return yield* refuse(`Git does not recognize the source checkout: ${source}`);
          const common = yield* fileSystem.realPath(yield* commonGitDir(source));
          yield* assertNotStockT3Home(common);
          // An ignored folder can hold another worktree, whose files Git status never reports.
          for (const [line] of registrations) {
            const other = line?.startsWith("worktree ")
              ? line.slice("worktree ".length)
              : undefined;
            if (
              other !== undefined &&
              other !== target &&
              other !== expected &&
              (isWithinRoot(path, other, expected) || isWithinRoot(path, other, target)) &&
              !paths.some(
                (known) =>
                  known === other ||
                  path.resolve(canonicalRoot, path.relative(root, known)) === other,
              ) &&
              Option.isSome(yield* lstat(other))
            )
              return yield* refuse(`The checkout contains another worktree: ${other}`);
          }
          const registered = registrations.filter(
            ([line]) => line === `worktree ${expected}` || line === `worktree ${target}`,
          );
          const priorCheckout = state.checkouts.find((outcome) => outcome.path === target);
          const priorBranch = state.branches.find((outcome) => outcome.path === target);
          const checkoutDone =
            priorCheckout?.status === "removed" || priorCheckout?.status === "already_removed";
          const branchDone =
            priorBranch?.status === "removed" || priorBranch?.status === "already_removed";
          const present = Option.isSome(yield* lstat(target));
          if (checkoutDone && present)
            return yield* refuse(`A path reappeared at a previously removed checkout: ${target}`);
          if (
            registered.length > 1 ||
            registered.some((record) =>
              record.some((line) => line === "locked" || line.startsWith("locked ")),
            )
          )
            return yield* refuse(`Locked or ambiguous worktree: ${target}`);
          if (present) {
            const dotGit = yield* lstat(path.join(target, ".git"));
            const dir = yield* linkedGitDir(entry);
            if (
              Option.isNone(dotGit) ||
              dotGit.value.type !== "File" ||
              dir === null ||
              registered.length !== 1 ||
              !registered[0]!.includes(`branch ${branchRef}`)
            )
              return yield* refuse(`Unrecognized Git worktree: ${target}`);
            const realDir = yield* fileSystem.realPath(dir);
            yield* assertNotStockT3Home(realDir);
            if (
              path.dirname(realDir) !== path.join(common, "worktrees") ||
              (yield* fileSystem.lstat(dir)).type !== "Directory"
            )
              return yield* refuse(`Unrecognized Git administrative path: ${dir}`);
            const backPointer = yield* fileSystem.readFileString(path.join(realDir, "gitdir"));
            if (
              path.resolve(realDir, backPointer.trimEnd()) !== path.join(expected, ".git") &&
              path.resolve(realDir, backPointer.trimEnd()) !== path.join(target, ".git")
            )
              return yield* refuse(`Git administrative pointer does not match ${target}.`);
            for (const name of yield* fileSystem.readDirectory(realDir)) {
              // With rerere enabled, Git leaves an empty MERGE_RR even after a clean commit.
              if (name === "MERGE_RR") {
                const record = yield* fileSystem.lstat(path.join(realDir, name));
                if (record.type === "File" && record.size === 0n) continue;
              }
              if (
                name.endsWith(".lock") ||
                /^(?:MERGE_|REBASE_|CHERRY_PICK_|REVERT_|BISECT_|rebase-|sequencer|AUTO_MERGE|SQUASH_MSG)/u.test(
                  name,
                )
              )
                return yield* refuse(`A Git operation is in progress at ${target}.`);
            }
            yield* command(target, ["ls-files", "-v", "--stage", "-z"], false, (record) =>
              /^H (?:100644|100755|120000) (?:[0-9a-f]{40}|[0-9a-f]{64}) 0\t[\s\S]/u.test(record)
                ? null
                : `The checkout has submodules, unmerged or hidden index entries: ${target}`,
            );
            const children = paths.filter(
              (child) => child !== target && isWithinRoot(path, child, target),
            );
            const ignored: Array<string> = [];
            yield* command(
              target,
              [
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--ignore-submodules=none",
                "--untracked-files=all",
                "--ignored=matching",
              ],
              false,
              (record) => {
                if (record.startsWith("!! ")) {
                  ignored.push(path.resolve(target, record.slice(3)));
                  return null;
                }
                if (record.startsWith("?? ")) {
                  const changed = path.resolve(target, record.slice(3));
                  if (children.some((child) => isWithinRoot(path, changed, child))) return null;
                }
                return `The checkout has local or untracked files: ${target}`;
              },
            );
            for (const record of ignored) yield* inspectIgnored(target, record, children);
          } else if (registered.length !== 0) {
            return yield* refuse(`The missing checkout still has a Git registration: ${target}`);
          }
          const tip = yield* command(
            source,
            ["show-ref", "--verify", "--quiet", "--", branchRef],
            true,
          );
          if (tip.exitCode !== 0 && tip.exitCode !== 1)
            return yield* refuse(`Git could not read the branch ref in ${source}.`);
          if (branchDone) {
            if (tip.exitCode === 0)
              return yield* refuse(`A branch reappeared after cleanup removed it: ${branchRef}`);
            return { ...entry, present: false, oid: undefined };
          }
          const oid =
            tip.exitCode === 0
              ? (yield* command(source, [
                  "rev-parse",
                  "--verify",
                  `${branchRef}^{commit}`,
                ])).stdout.trim()
              : undefined;
          if (
            present ||
            (oid !== undefined &&
              state.deleteBranch &&
              proof?.deletionIntentOid === undefined &&
              state.checkoutPathsToRemove?.includes(target) === true)
          ) {
            const refs = yield* integrationRefs(source, proof?.integrationRef);
            if (refs.length === 0)
              return yield* refuse(`No independent integration ref for ${target}.`);
            const head = present
              ? (yield* command(target, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim()
              : oid;
            if (head === undefined || oid !== head)
              return yield* refuse(`The checkout tip is not integrated: ${target}`);
            const integrated = Effect.gen(function* () {
              for (const ref of refs) if (yield* holdsWork(source, ref, head)) return true;
              return false;
            });
            let merged = yield* integrated;
            if (!merged && !refreshed.has(source)) {
              refreshed.add(source);
              yield* refreshIntegrationRef(source);
              merged = yield* integrated;
            }
            if (!merged) return yield* refuse(`The checkout tip is not integrated: ${target}`);
          }
          return { ...entry, present, oid };
        });
        const layoutOnly = Effect.fnUntraced(function* inspectLayout(
          target: string,
        ): Effect.fn.Return<boolean, PlatformError.PlatformError> {
          if (paths.includes(target)) return true;
          const info = yield* lstat(target);
          if (Option.isNone(info)) return true;
          if (info.value.type === "SymbolicLink") {
            if (folder === null) return false;
            const original = path.resolve(folder.anchor, path.relative(root, target));
            return (
              path.resolve(path.dirname(target), yield* fileSystem.readLink(target)) === original
            );
          }
          if (info.value.type !== "Directory") return false;
          for (const name of yield* fileSystem.readDirectory(target)) {
            if (!(yield* inspectLayout(path.join(target, name)))) return false;
          }
          return true;
        });
        if (!(yield* layoutOnly(root)))
          return kept("The task folder contains files outside its recorded checkouts.", paths);
        const inspection = yield* Effect.result(Effect.forEach(checkoutList, inspect));
        if (inspection._tag === "Failure") {
          const reason = failureDetail(inspection.failure);
          return state.checkouts.some((outcome) => outcome.status !== "kept") ||
            state.branches.some((outcome) => outcome.status !== "kept")
            ? {
                checkouts: [...state.checkouts],
                branches: [...state.branches],
                reconciliationReason: reason,
              }
            : kept(reason, paths);
        }
        yield* authorize;
        yield* checkBindings;
        yield* checkProcesses;
        // Keep the store record through every Git step, including interrupted or failed removals.
        state = {
          ...state,
          checkoutPathsToRemove:
            state.checkoutPathsToRemove ??
            inspection.success
              .filter(({ present }) => present)
              .map(({ worktreePath }) => worktreePath),
        };
        yield* record(state, { retireSharers: true });
        pending = true;
        fenced = true;
        const checkouts: WorktreeCleanupOutcome[] = [...state.checkouts];
        const branches: WorktreeCleanupOutcome[] = [...state.branches];
        for (const target of paths) {
          if (!checkouts.some((outcome) => outcome.path === target))
            checkouts.push({
              path: target,
              status: "kept",
              reason: "Checkout removal is pending.",
            });
          if (!branches.some((outcome) => outcome.path === target))
            branches.push({ path: target, status: "kept", reason: "Checkout removal is pending." });
        }
        const update = (outcomes: WorktreeCleanupOutcome[], outcome: WorktreeCleanupOutcome) => {
          const index = outcomes.findIndex((previous) => previous.path === outcome.path);
          if (index === -1) outcomes.push(outcome);
          else outcomes[index] = outcome;
        };
        observed = { checkouts, branches };
        let recordedFolder = folder;
        for (const entry of inspection.success) {
          yield* authorize;
          yield* checkBindings;
          yield* checkProcesses;
          const { worktreePath: target, repositoryPath: source, present, oid, proof } = entry;
          const priorCheckout = checkouts.find((outcome) => outcome.path === target);
          const priorBranch = branches.find((outcome) => outcome.path === target);
          const checkoutDone =
            priorCheckout?.status === "removed" || priorCheckout?.status === "already_removed";
          const branchDone =
            priorBranch?.status === "removed" || priorBranch?.status === "already_removed";
          if (checkoutDone) {
            if (Option.isSome(yield* lstat(target)))
              return {
                checkouts,
                branches,
                reconciliationReason: `A path reappeared at a previously removed checkout: ${target}`,
              };
          } else {
            const mutation = yield* Effect.result(
              Effect.gen(function* () {
                if (present) {
                  const rechecked = yield* inspect(entry);
                  if (!rechecked.present || rechecked.oid !== oid)
                    return yield* refuse("The checkout changed during cleanup.");
                  yield* checkProcesses;
                  yield* checkBindings;
                  yield* authorize;
                  yield* command(source, ["worktree", "remove", "--", target]);
                }
              }),
            );
            if (mutation._tag === "Failure") {
              update(checkouts, {
                path: target,
                status: present && Option.isNone(yield* lstat(target)) ? "removed" : "kept",
                reason: failureDetail(mutation.failure),
              });
              update(branches, {
                path: target,
                status: "kept",
                reason: "Checkout removal failed.",
              });
              yield* record({ ...state, checkouts: [...checkouts], branches: [...branches] });
              return { checkouts, branches };
            }
            update(checkouts, { path: target, status: present ? "removed" : "already_removed" });
            yield* record({ ...state, checkouts: [...checkouts], branches: [...branches] });
          }
          if (branchDone) {
            const recheckTip = yield* command(
              source,
              ["show-ref", "--verify", "--quiet", "--", branchRef],
              true,
            );
            if (recheckTip.exitCode === 0)
              return {
                checkouts,
                branches,
                reconciliationReason: `A branch reappeared after cleanup removed it: ${branchRef}`,
              };
            if (recheckTip.exitCode !== 1)
              return {
                checkouts,
                branches,
                reconciliationReason: `Git could not read the branch ref in ${source}.`,
              };
            continue;
          }
          const ownedRemoval = state.checkoutPathsToRemove?.includes(target) === true;
          const outcome = yield* Effect.gen(function* () {
            const retain = (reason: string): WorktreeCleanupOutcome => ({
              path: target,
              status: "kept",
              reason,
            });
            if (!state.deleteBranch) return retain("Branch deletion was not requested.");
            if (recordedFolder === null || proof?.createdBranch?.name !== branch)
              return retain("No branch creation proof.");
            if (!ownedRemoval) return retain("Checkout was already absent before cleanup.");
            if (oid === undefined) return { path: target, status: "already_removed" as const };
            // Even the same OID may be a new branch after a crash between Git and the receipt.
            if (proof.deletionIntentOid !== undefined)
              return retain("Branch exists after an interrupted deletion attempt.");
            if (
              (yield* command(
                source,
                ["merge-base", "--is-ancestor", proof.createdBranch.oid, oid],
                true,
              )).exitCode !== 0
            )
              return retain("Branch tip does not descend from its recorded creation commit.");
            const listed = yield* command(source, ["worktree", "list", "--porcelain", "-z"]);
            if (listed.stdout.split("\0").includes(`branch ${branchRef}`))
              return retain("Branch is checked out elsewhere.");
            const checkBranchUsers = Effect.gen(function* () {
              const retired = new Set([threadId]);
              for (const { shell } of (yield* readSharers).sharers) {
                if (shell.worktreeCleanupState === undefined)
                  return `Subagent ${shell.id} shares this worktree and still has active or pending work.`;
                yield* checkSharer(shell.id);
                retired.add(shell.id);
              }
              const { threads, archivedThreads } = yield* projections.getShellSnapshot();
              if (
                [...threads, ...archivedThreads].some(
                  (other) => other.branch === branch && !retired.has(other.id),
                )
              )
                return "Another thread uses this branch name.";
              return null;
            });
            const branchBlocked = yield* checkBranchUsers;
            if (branchBlocked !== null) return retain(branchBlocked);
            yield* authorize;
            const intent = { ...proof, deletionIntentOid: oid };
            recordedFolder =
              target === recordedFolder.projectPath
                ? { ...recordedFolder, primary: intent }
                : { ...recordedFolder, tracked: { ...recordedFolder.tracked, [source]: intent } };
            yield* store.put(recordedFolder);
            const listedAfterPut = yield* command(source, [
              "worktree",
              "list",
              "--porcelain",
              "-z",
            ]);
            if (listedAfterPut.stdout.split("\0").includes(`branch ${branchRef}`))
              return retain("Branch is checked out elsewhere.");
            const branchBlockedAfterPut = yield* checkBranchUsers;
            if (branchBlockedAfterPut !== null) return retain(branchBlockedAfterPut);
            yield* authorize;
            const deleted = yield* command(
              source,
              ["update-ref", "--no-deref", "-d", branchRef, oid],
              true,
            );
            if (deleted.exitCode !== 0)
              return retain(
                `Git update-ref compare-and-delete failed for ${branchRef}: ${deleted.stderr.trim() || deleted.exitCode}`,
              );
            yield* git.invalidateRefs(source);
            return { path: target, status: "removed" as const };
          }).pipe(
            Effect.catch((cause) =>
              Effect.succeed({
                path: target,
                status: "kept" as const,
                reason: failureDetail(cause),
              }),
            ),
          );
          update(branches, outcome);
          yield* record({ ...state, checkouts: [...checkouts], branches: [...branches] });
        }
        if (folder !== null && (!(yield* layoutOnly(root)) || !(yield* removeLinks(root)))) {
          yield* record({ ...state, checkouts, branches });
          return { checkouts, branches, reconciliationReason: "Task folder still contains files." };
        }
        const reconciled = { ...state, checkouts, branches, reconciled: true };
        yield* record(reconciled);
        if (folder !== null) yield* store.remove(root);
        yield* record({ ...reconciled, status: "completed" });
        pending = false;
        return { checkouts, branches };
      });
      const result = yield* tryWorkspaceCleanupReservation(
        fileSystem,
        path,
        [root, ...checkoutPaths],
        Effect.forEach(checkoutPaths, (target) =>
          canonicalWorkspacePath(fileSystem, path, target),
        ).pipe(Effect.flatMap((directories) => tryWorkspaceLeases(directories, operation))),
      ).pipe(
        Effect.catch((cause) => {
          const reason = cause._tag === "WorkspaceBusyError" ? "busy" : failureDetail(cause);
          return Effect.succeed(
            observed === undefined || observed.checkouts.length === 0
              ? kept(reason, checkoutPaths)
              : {
                  checkouts: observed.checkouts,
                  branches: observed.branches,
                  reconciliationReason: reason,
                },
          );
        }),
      );
      return pending ? { ...result, reconciliationPending: true as const } : result;
    },
    Effect.mapError(fail("remove", "Could not read cleanup state")),
  );

  return cleanupMerged;
});
