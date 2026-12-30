// @effect-diagnostics nodeBuiltinImport:off -- readdir with file types drives the cleanup scan
import * as NodeFSP from "node:fs/promises";
import {
  GitCommandError,
  type GitManagerServiceError,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type WorktreeCleanupRules,
} from "@hobotnica/contracts";
import { isNetworkPath } from "@hobotnica/shared/path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

import type * as GitManager from "../git/GitManager.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { NON_INTERACTIVE_GIT_ENV } from "../vcs/GitVcsDriverCore.fetch.ts";
import { isNonRepositoryGitStderr, worktreeOperationMarkers } from "../vcs/GitVcsDriverCore.ts";
import { errorCode, type storageCleanupPullRequestMerged } from "./policies.ts";

// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);

class PnpmModulesManifestParseError extends Schema.TaggedError<PnpmModulesManifestParseError>()(
  "PnpmModulesManifestParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<WorktreeDirectoryReadError>()(
  "WorktreeDirectoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

export function makeWorktreeInspector(deps: {
  readonly git: GitVcsDriver.GitVcsDriver["Service"];
  readonly gitManager: GitManager.GitManager["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly pathKey: (target: string) => string;
  readonly inside: (root: string, target: string) => boolean;
  readonly pullRequestMerged: typeof storageCleanupPullRequestMerged;
}) {
  const { git, gitManager, fs, path, pathKey, inside, pullRequestMerged } = deps;

  // pnpm imports packages by clone or reflink when its store shares a device
  // with the worktree. Those files have one link but share blocks with the
  // store, so removing them frees almost nothing. A store on another device
  // forces real copies, which still count.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string) {
      const nodeModules = path.join(root, "node_modules");
      const manifestPath = path.join(nodeModules, ".modules.yaml");
      if ((yield* fs.lstat(manifestPath)).type !== "File") return null;
      const text = yield* fs.readFileString(manifestPath);
      const manifest = yield* decodePnpmModulesManifest(
        yield* Effect.try({
          try: () => parseYaml(text),
          catch: (cause) => new PnpmModulesManifestParseError({ cause }),
        }),
      );
      // An agent can write this manifest, and statting a network path makes
      // Windows sign in to its host with the user's NTLM credentials.
      if (isNetworkPath(manifest.storeDir) || isNetworkPath(manifest.virtualStoreDir ?? "")) {
        return null;
      }
      const virtualStore = path.resolve(nodeModules, manifest.virtualStoreDir ?? ".pnpm");
      const [store, virtual] = yield* Effect.all([
        fs.stat(manifest.storeDir),
        fs.stat(virtualStore),
      ]);
      return store.dev === virtual.dev ? virtualStore : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (
      worktreePath: string,
      inspectRepositories: boolean | "plain-folder" | "markers-only" = false,
      packages?: { folders: string[]; cutoff: number },
    ) {
      const root = yield* fs.realPath(worktreePath);
      const markersOnly = inspectRepositories === "markers-only";
      const device = packages ? (yield* fs.lstat(root)).dev : undefined;
      const skipped =
        markersOnly || (packages && !packages.folders.includes(path.join(root, "node_modules")))
          ? null
          : yield* sharedPnpmVirtualStore(root);
      const incomplete = { bytes: null, reason: "worktree could not be fully inspected" };
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const moduleStores: string[] = [];
      if (
        !packages &&
        (inspectRepositories === true || markersOnly) &&
        (yield* fs.exists(path.join(root, ".gitmodules")))
      ) {
        const submodules = yield* git.execute({
          operation: "StorageCleanup.nestedRepositories",
          cwd: root,
          args: [
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ],
          maxOutputBytes: 64 * 1024,
        });
        if (submodules.stdoutTruncated || submodules.stderrTruncated) return incomplete;
        for (const submodule of submodules.stdout.split("\0").filter(Boolean)) {
          repositories.add(pathKey(path.resolve(submodule)));
          repositories.add(pathKey(path.resolve(submodule, ".git")));
          moduleStores.push(pathKey(path.resolve(submodule, ".git", "modules")));
        }
      }
      // Git status omits ignored repositories, and worktree remove deletes them.
      // Registered submodules have their own recursive safety checks.
      const isNestedRepository = (target: string, names: ReadonlyArray<string>) => {
        const key = pathKey(target);
        if (
          repositories.has(key) ||
          moduleStores.some((store) => key === store || inside(store, key))
        )
          return false;
        const markers = new Set(names.map((name) => name.toLowerCase()));
        return (
          markers.has(".git") ||
          (markers.has("head") && markers.has("objects") && markers.has("refs"))
        );
      };
      // A gitfile whose target is missing holds no repository data. An unreadable one counts.
      // Parsed and joined as Git does: only trailing CR/LF is stripped, and `..` is left to the
      // kernel so a symlinked parent resolves the same way.
      const isDanglingGitfile = Effect.fn("storageCleanup.isDanglingGitfile")(
        function* (directory: string, name: string) {
          const gitPath = path.join(directory, name);
          if ((yield* fs.lstat(gitPath)).type !== "File") return false;
          const contents = (yield* fs.readFileString(gitPath)).replace(/[\r\n]+$/u, "");
          if (!contents.startsWith("gitdir: ") || contents.length === 8) return false;
          const gitDir = contents.slice(8);
          // Statting a network path makes Windows sign in to its host with the user's credentials.
          if (isNetworkPath(gitDir)) return false;
          return !(yield* fs.exists(path.isAbsolute(gitDir) ? gitDir : `${directory}/${gitDir}`));
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [...(packages?.folders ?? [root])];
      let entries = 1;
      let bytes = 0;
      while (pending.length > 0) {
        const inspected = yield* Effect.forEach(
          pending.splice(-8),
          // Untraced: this runs once per entry, and a worktree can hold millions.
          Effect.fnUntraced(function* (target) {
            const empty = { target, bytes: 0, names: [], children: [] };
            const inStore = skipped !== null && (target === skipped || inside(skipped, target));
            if (inStore && !inspectRepositories) return empty;
            // The final pass only queues directories from readdir, avoiding a second stat per file.
            const stat = markersOnly && !packages ? null : yield* fs.lstat(target);
            if (stat?.type === "SymbolicLink") return empty;
            if (
              packages &&
              stat &&
              (stat.dev !== device ||
                !Option.exists(stat.mtime, (mtime) => mtime.getTime() < packages.cutoff))
            )
              return null;
            if ((yield* fs.realPath(target)) !== target) return null;
            if (stat === null || stat.type === "Directory") {
              if (!inStore && !markersOnly) {
                const names = yield* fs.readDirectory(target);
                return { target, bytes: 0, names, children: names };
              }
              const dirents = yield* Effect.tryPromise({
                try: () => NodeFSP.readdir(target, { withFileTypes: true }),
                catch: (cause) => new WorktreeDirectoryReadError({ cause }),
              });
              return {
                target,
                bytes: 0,
                names: dirents.map((entry) => entry.name),
                children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
              };
            }
            // Removing a shared hardlink leaves its blocks allocated.
            if (stat.type !== "File" || Option.getOrElse(stat.nlink, () => 1n) !== 1n) return empty;
            const bytes = Option.match(stat.blocks, {
              onNone: () => Number(stat.size),
              onSome: (blocks) => Number(blocks * 512n),
            });
            return { ...empty, bytes };
          }),
          { concurrency: "unbounded" },
        );
        for (const result of inspected) {
          if (result === null) return incomplete;
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              !packages && name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (isNestedRepository(result.target, names))
              return { bytes: null, reason: "contains a nested Git repository" };
          }
          bytes += result.bytes;
          entries += result.names.length;
          if (entries > 2_000_000) return incomplete;
          for (const name of result.children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return incomplete;
            pending.push(child);
          }
        }
      }
      return { bytes, reason: null };
    },
    // No time limit: the entry cap bounds the walk, and a removal that timed out would
    // repeat the whole walk on every sweep without ever deleting the worktree.
    Effect.orElseSucceed(() => ({ bytes: null, reason: "worktree could not be fully inspected" })),
  );

  // Bound full size measurements under a workspace lease, which provider startup waits on.
  const measureWorktreeBounded = (...args: Parameters<typeof measureWorktree>) =>
    measureWorktree(...args).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.succeed({ bytes: null, reason: "worktree could not be fully inspected" }),
      }),
    );

  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
  ) {
    const contains = (projectPath: string) =>
      worktreePaths.some(
        (worktreePath) =>
          pathKey(projectPath) === pathKey(worktreePath) || inside(worktreePath, projectPath),
      );
    for (const project of projects) {
      const projectPath = path.resolve(project.workspaceRoot);
      if (contains(projectPath)) return true;
      const realPath = yield* fs
        .realPath(projectPath)
        .pipe(Effect.orElseSucceed(() => projectPath));
      if (contains(realPath)) return true;
    }
    return false;
  });

  // Small Git reads avoid the diffs and counts statusDetailsLocal computes for every worktree.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.branchChanged",
        command: "git",
        cwd,
        detail,
      });
    // Return null for missing/non-repository cwd; force untranslated git diagnostics for matching.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchChanged",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      if (isNonRepositoryGitStderr(result.stderr)) return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    const state = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      ...worktreeOperationMarkers.flatMap((marker) => ["--git-path", marker]),
    ]);
    if (state === null) return true;
    const [index, ...operations] = state.stdout.trimEnd().split(/\r?\n/);
    if (index === undefined || operations.length !== worktreeOperationMarkers.length) return true;
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    // A paused operation can have clean porcelain status and still hold an autostash.
    for (const operation of operations) {
      if (yield* fs.exists(path.resolve(cwd, operation))) return true;
    }
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      return unreachable === null || unreachable.stdout.trim() !== "";
    }
    const ref = head.stdout.trim();
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length).trim() : null;
    return name !== branch;
  });

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> =
      [];
    let overflow = false;
    yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null || !hiddenTag.test(match[1]!) || match[2] === "160000") return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = true;
          }),
      },
    });
    if (overflow) return "hidden tracked files exceed the inspection limit";
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed(null),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry === null) continue;
      if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
      else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  // A worktree can outlive its project moving to another clone. Git removes a
  // worktree through the repository that registered it, not through the
  // project's current checkout, so resolve the owning repository first.
  const worktreeRepository = Effect.fn("StorageCleanup.worktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "StorageCleanup.worktreeRepository",
      cwd: worktreePath,
      args: ["rev-parse", "--git-common-dir"],
    });
    const resolved = path.resolve(worktreePath, commonDir.stdout.trim());
    return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
  });

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=all",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      count++;
      if (/^[RC]|^.[RC]/.test(records[i]!)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd);
    if (hidden !== null) return hidden;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const ignored = yield* git.execute({
      operation: "StorageCleanup.ignoredFiles",
      cwd,
      args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (ignored.stdoutTruncated) return "ignored files exceed the inspection limit";
    const file = ignored.stdout
      .split("\0")
      .find((entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry));
    return file === undefined ? null : `has ignored files (${file})`;
  });

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (cwd: string, rules: WorktreeCleanupRules) {
      const inspect = (args: string[], maxOutputBytes = 64 * 1024) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const stored = yield* fs.exists(modules);
      if (!stored && !(yield* fs.exists(path.join(cwd, ".gitmodules"))))
        return { force: false, reason: null };
      const populated = yield* inspect([
        "submodule",
        "foreach",
        "--recursive",
        "--quiet",
        'printf "%s\\0" "$toplevel/$sm_path"',
      ]);
      if (populated.stdoutTruncated || populated.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const paths = populated.stdout.split("\0").filter(Boolean);
      const pending = [modules];
      for (const submodule of paths) {
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        pending.push(directory.stdout.replace(/\n$/, ""));
      }
      const visited = new Set<string>();
      while (pending.length > 0) {
        const directory = pending.pop()!;
        if (!(yield* fs.exists(directory))) continue;
        const canonical = yield* fs.realPath(directory);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        if (visited.size > 10_000)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        if ((yield* fs.stat(directory)).type !== "Directory")
          return { force: false, reason: "submodule repository could not be inspected" };
        if (yield* fs.exists(path.join(directory, "HEAD"))) {
          const unpushed = yield* inspect([
            "--git-dir",
            directory,
            "--work-tree",
            cwd,
            "rev-list",
            "--max-count=1",
            "HEAD",
            // Checkpoint refs hold workspace snapshots, not commits a user could lose.
            "--exclude=refs/t3/*",
            "--all",
            "--reflog",
            "--not",
            "--remotes",
          ]);
          if (unpushed.stdoutTruncated || unpushed.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          if (unpushed.stdout.trim() !== "")
            return { force: false, reason: "submodule has commits not on a remote-tracking ref" };
          pending.push(path.join(directory, "modules"));
        } else {
          for (const name of yield* fs.readDirectory(directory))
            pending.push(path.join(directory, name));
        }
      }
      // Check files after walking stored history to shorten the gap before forced removal.
      for (const submodule of paths) {
        const changes = yield* localChangesReason(submodule, rules);
        if (changes !== null) return { force: false, reason: `submodule ${changes}` };
      }
      const force = stored || paths.length > 0;
      if (force && rules.worktreeKeepWhen !== "tracked-changes") {
        const root = yield* fs.realPath(cwd);
        // Git status and foreach omit files inside deinitialized gitlink directories.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const repository of [root, ...paths]) {
          const index = yield* inspect(
            ["-C", repository, "ls-files", "--stage", "-z"],
            16 * 1024 * 1024,
          );
          if (index.stdoutTruncated || index.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          for (const entry of index.stdout.split("\0")) {
            if (!entry.startsWith("160000 ")) continue;
            const submodule = path.resolve(repository, entry.slice(entry.indexOf("\t") + 1));
            if (!inside(root, submodule))
              return { force: false, reason: "submodules could not be inspected" };
            if (!populatedPaths.has(pathKey(submodule)) && (yield* fs.exists(submodule)))
              unchecked.push(submodule);
          }
        }
        let inspected = unchecked.length;
        while (unchecked.length > 0) {
          if (inspected > 10_000)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          const target = unchecked.pop()!;
          if (
            (yield* fs.realPath(target)) !== path.resolve(target) ||
            (yield* fs.stat(target)).type !== "Directory"
          )
            return { force: false, reason: "submodule has local files" };
          if (path.basename(target) === "node_modules") continue;
          const names = yield* fs.readDirectory(target);
          inspected += names.length;
          for (const name of names) unchecked.push(path.join(target, name));
        }
      }
      return { force, reason: null };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const makeSweepMergeChecker = () => {
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const defaultBranches = new Map<string, string | null>();
    // Subagents share parent branches, and each refresh asks the host.
    const branchPullRequests = new Map<
      string,
      Exit.Exit<GitManager.GitBranchPullRequest | null, GitManagerServiceError>
    >();
    const branchPullRequest = Effect.fnUntraced(function* (worktreePath: string, branch: string) {
      const key = `${yield* worktreeRepository(worktreePath)}\0${branch}`;
      let lookup = branchPullRequests.get(key);
      if (lookup === undefined) {
        lookup = yield* Effect.exit(
          gitManager.branchPullRequest(
            { cwd: worktreePath, branch },
            { refresh: true, includeHeadRepository: true },
          ),
        );
        branchPullRequests.set(key, lookup);
      }
      return yield* lookup;
    });

    return Effect.fnUntraced(function* (input: {
      readonly worktreePath: string;
      readonly projectWorkspaceRoot: string;
      readonly headCommitSha: string;
      readonly thread: Pick<OrchestrationV2ThreadShell, "id" | "branch" | "lineage">;
      readonly threadsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
      readonly settledThread: OrchestrationV2ThreadShell | undefined;
      readonly settings: WorktreeCleanupRules;
      readonly unchangedApplies: boolean;
      readonly notDueReason: string;
    }) {
      const {
        worktreePath,
        projectWorkspaceRoot,
        headCommitSha,
        thread,
        threadsById,
        settledThread,
        settings,
        unchangedApplies,
        notDueReason,
      } = input;
      const repositoryCwd = path.resolve(projectWorkspaceRoot);
      const remotes = yield* git.execute({
        operation: "StorageCleanup.listRemotes",
        cwd: repositoryCwd,
        args: ["remote"],
      });
      const remote =
        remotes.stdout.trim() === "" ? null : yield* git.resolvePrimaryRemoteName(repositoryCwd);
      let branch: string | null | undefined;
      let defaultRef: string;
      if (remote === null) {
        if (!unchangedApplies)
          return {
            eligible: false as const,
            keepReason: settings.worktreeUnchanged
              ? notDueReason
              : "no remote is configured for merged-worktree cleanup",
          };
        const projectHead = yield* git.execute({
          operation: "StorageCleanup.resolveProjectBranch",
          cwd: repositoryCwd,
          args: ["symbolic-ref", "--quiet", "HEAD"],
          allowNonZeroExit: true,
        });
        if (projectHead.exitCode !== 0)
          return { eligible: false as const, keepReason: "project branch is unavailable" };
        defaultRef = projectHead.stdout.trim();
        branch = defaultRef.slice("refs/heads/".length);
      } else {
        const defaultBranchKey = `${repositoryCwd}\0${remote}`;
        branch = defaultBranches.get(defaultBranchKey);
        if (branch === undefined) {
          branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
          // Without a local HEAD ref, only the remote can identify its default;
          // a conventional name may be a feature branch.
          if (branch === null) {
            branch = yield* git
              .execute({
                operation: "StorageCleanup.resolveDefaultBranch",
                cwd: repositoryCwd,
                args: ["ls-remote", "--symref", "--", remote, "HEAD"],
                env: NON_INTERACTIVE_GIT_ENV,
                timeoutMs: 20_000,
              })
              .pipe(
                Effect.map(
                  (result) => /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
                ),
                Effect.orElseSucceed(() => null),
              );
          }
          defaultBranches.set(defaultBranchKey, branch);
        }
        if (branch === null)
          return { eligible: false as const, keepReason: "default branch is unavailable" };
        defaultRef = `refs/remotes/${remote}/${branch}`;
        const refreshed =
          refreshedDefaultRefs.get(repositoryCwd) ??
          new Map<string, Exit.Exit<void, GitCommandError>>();
        let refresh = refreshed.get(defaultRef);
        if (refresh === undefined) {
          refresh = yield* Effect.exit(
            git.fetchRemoteTrackingBranch({
              cwd: repositoryCwd,
              remoteName: remote,
              remoteBranch: branch,
            }),
          );
          refreshed.set(defaultRef, refresh);
          refreshedDefaultRefs.set(repositoryCwd, refreshed);
        }
        yield* refresh;
      }
      const base = yield* git.resolveCommit({
        cwd: worktreePath,
        revision: defaultRef,
      });
      const ancestor = yield* git.execute({
        operation: "StorageCleanup.integratedBranch",
        cwd: worktreePath,
        args: ["merge-base", "--is-ancestor", headCommitSha, base.commitSha],
        allowNonZeroExit: true,
      });
      const integrated = ancestor.exitCode === 0;
      let eligible = integrated && unchangedApplies;
      let removalReason = "";
      if (eligible)
        removalReason =
          remote === null
            ? "no commits beyond the project branch"
            : "no commits beyond the default branch";
      // A subagent's isolated branch ships through its parent's pull request or a direct
      // merge, never a pull request of its own, so a finished one counts once on the default.
      const subagentFinished =
        settings.worktreeOnMerge &&
        thread.lineage.relationshipToParent === "subagent" &&
        settledThread !== undefined;
      if (!eligible && integrated && remote !== null && subagentFinished) {
        eligible = true;
        removalReason = "work is on the default branch";
      }
      if (!eligible && remote !== null && settings.worktreeOnMerge && thread.branch !== null) {
        const pullRequest = yield* branchPullRequest(worktreePath, thread.branch);
        eligible = pullRequestMerged(pullRequest, {
          branch: thread.branch,
          defaultBranch: branch,
          headSha: headCommitSha,
          integrated,
        });
        if (eligible) removalReason = "pull request was merged";
      }
      // Squash and rebase merges leave a subagent's commits off the default branch, so
      // its work counts as shipped when a parent's merged pull request head contains it.
      if (!eligible && subagentFinished && remote !== null) {
        const seen = new Set<string>([thread.id]);
        let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
        while (!eligible && child.lineage.relationshipToParent === "subagent") {
          const parent = threadsById.get(child.lineage.parentThreadId!);
          if (parent === undefined || seen.has(parent.id)) break;
          seen.add(parent.id);
          child = parent;
          if (parent.branch === null || parent.branch === thread.branch) continue;
          const pullRequest = yield* branchPullRequest(worktreePath, parent.branch);
          const headSha = pullRequest?.headSha;
          if (
            pullRequest?.state !== "merged" ||
            pullRequest.baseRef !== branch ||
            typeof headSha !== "string" ||
            !/^[0-9a-f]{40,64}$/i.test(headSha)
          )
            continue;
          const shipped = yield* git.execute({
            operation: "StorageCleanup.shippedThroughParent",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", headCommitSha, headSha],
            allowNonZeroExit: true,
          });
          eligible = shipped.exitCode === 0;
          if (eligible) removalReason = "parent's pull request was merged";
        }
      }
      if (!eligible) {
        return {
          eligible: false as const,
          keepReason:
            remote === null && !integrated ? "has commits beyond the project branch" : notDueReason,
        };
      }
      return { eligible: true as const, removalReason };
    });
  };

  return {
    measureWorktree,
    measureWorktreeBounded,
    containsProjectRoot,
    branchChanged,
    worktreeRepository,
    localChangesReason,
    submoduleRemoval,
    makeSweepMergeChecker,
  };
}
