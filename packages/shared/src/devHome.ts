// @effect-diagnostics nodeBuiltinImport:off -- Symlink/lstat inspection for hard ~/.t3 coexistence isolation runs synchronously before any directory or lock creation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "./HostProcess.ts";

const MAX_SYMLINK_HOPS = 40;
const IS_WIN32 = NodePath.sep === "\\";
const SQLITE_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const STOCK_SQLITE_RELATIVE_PATHS = [
  NodePath.join("userdata", "statev2.sqlite"),
  NodePath.join("dev", "statev2.sqlite"),
  NodePath.join("userdata", "state.sqlite"),
] as const;

type SymlinkResolutionResult =
  | {
      readonly ok: true;
      readonly resolved: string;
      readonly visited: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly inspectedPath: string;
      readonly reason: string;
    };

export class StockT3HomeForbiddenError extends Schema.TaggedError<StockT3HomeForbiddenError>()(
  "StockT3HomeForbiddenError",
  {
    candidatePath: Schema.String,
    resolvedPath: Schema.String,
    stockT3Home: Schema.String,
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const detail = this.reason ? ` (${this.reason})` : "";
    return `Refusing to use ${this.candidatePath} (resolves to ${this.resolvedPath})${detail}: Hobotnica cannot use or modify the reserved ~/.t3 directory (${this.stockT3Home}). Use ~/.local/share/hobotnica, .hobotnica/dev, or another directory outside ~/.t3.`;
  }
}

function getErrnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function isMissingPathError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function readOsUserHomeDir(): string {
  try {
    return NodeOS.userInfo().homedir.trim();
  } catch {
    return "";
  }
}

function expandLeadingTilde(input: string, homeDir: string): string {
  if (input === "~") {
    return homeDir;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return NodePath.join(homeDir, input.slice(2));
  }
  return input;
}

function isSameOrInside(candidate: string, root: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${NodePath.sep}`) &&
      !(IS_WIN32 && rel.startsWith("../")) &&
      !NodePath.isAbsolute(rel))
  );
}

function splitPathSegments(remainder: string): string[] {
  // On POSIX, backslashes are valid filename characters and must stay inside a single component.
  const separatorPattern = IS_WIN32 ? /[/\\]+/ : /\/+/;
  return remainder
    .split(separatorPattern)
    .filter((segment) => segment.length > 0 && segment !== ".");
}

function joinSegments(base: string, segments: ReadonlyArray<string>): string {
  let result = base;
  for (const segment of segments) {
    result = segment === ".." ? NodePath.dirname(result) : NodePath.join(result, segment);
  }
  return result;
}

/**
 * Resolve a path component-by-component following symlinks (including dangling
 * symlinks, chained symlinks, and `symlink/../target` traversals) without
 * requiring trailing segments to exist on disk. Fails closed on unexpected
 * `lstatSync`/`readlinkSync` errors and symlink loops.
 */
function resolvePathThroughSymlinks(rawExpandedPath: string, cwd: string): SymlinkResolutionResult {
  const lexical = NodePath.resolve(cwd, rawExpandedPath);
  const visited: string[] = [lexical];

  const anchored = NodePath.isAbsolute(rawExpandedPath)
    ? rawExpandedPath
    : `${cwd}${NodePath.sep}${rawExpandedPath}`;
  const parsed = NodePath.parse(anchored);
  let current = parsed.root;
  const queue = splitPathSegments(anchored.slice(parsed.root.length));
  let hops = 0;

  while (queue.length > 0) {
    const segment = queue.shift()!;
    if (segment === "..") {
      current = NodePath.dirname(current);
      continue;
    }

    const next = NodePath.join(current, segment);
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(next);
    } catch (error) {
      if (isMissingPathError(error)) {
        current = next;
        continue;
      }
      return {
        ok: false,
        inspectedPath: next,
        reason: `lstat failed (${getErrnoCode(error) ?? "unknown"})`,
      };
    }

    if (stat.isSymbolicLink()) {
      const pathThroughLink = queue.length > 0 ? joinSegments(next, queue) : next;
      if (pathThroughLink !== lexical) {
        visited.push(pathThroughLink);
      }
      if (hops >= MAX_SYMLINK_HOPS) {
        return {
          ok: false,
          inspectedPath: pathThroughLink,
          reason: `ELOOP: exceeded ${MAX_SYMLINK_HOPS} symlink hops`,
        };
      }
      hops += 1;

      let target: string;
      try {
        target = NodeFS.readlinkSync(next);
      } catch (error) {
        return {
          ok: false,
          inspectedPath: next,
          reason: `readlink failed (${getErrnoCode(error) ?? "unknown"})`,
        };
      }

      if (NodePath.isAbsolute(target)) {
        const targetParsed = NodePath.parse(target);
        current = targetParsed.root;
        queue.unshift(...splitPathSegments(target.slice(targetParsed.root.length)));
      } else {
        queue.unshift(...splitPathSegments(target));
      }
      visited.push(joinSegments(current, queue));
      continue;
    }

    current = next;
  }

  if (current !== lexical) {
    visited.push(current);
  }
  return { ok: true, resolved: current, visited };
}

interface ForbiddenStockRoot {
  readonly canonical: string;
  readonly display: string;
  readonly isPrimaryHome: boolean;
}

type ForbiddenRootsResult =
  | { readonly ok: true; readonly roots: ReadonlyArray<ForbiddenStockRoot> }
  | { readonly ok: false; readonly inspectedPath: string; readonly reason: string };

function collectForbiddenStockRoots(homeDir: string, cwd: string): ForbiddenRootsResult {
  const roots = new Map<string, ForbiddenStockRoot>();
  const addRoot = (canonical: string, display: string, isPrimaryHome: boolean) => {
    const existing = roots.get(canonical);
    if (!existing) {
      roots.set(canonical, { canonical, display, isPrimaryHome });
    } else if (isPrimaryHome && !existing.isPrimaryHome) {
      roots.set(canonical, { canonical, display, isPrimaryHome: true });
    }
  };

  const addHome = (
    home: string,
    isPrimaryHome: boolean,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly inspectedPath: string; readonly reason: string } => {
    const stockLexical = NodePath.resolve(home, ".t3");
    addRoot(stockLexical, stockLexical, isPrimaryHome);

    const canonicalHomeResult = resolvePathThroughSymlinks(home, cwd);
    if (!canonicalHomeResult.ok) {
      return isPrimaryHome ? canonicalHomeResult : { ok: true };
    }
    const stockFromCanonicalHome = NodePath.resolve(canonicalHomeResult.resolved, ".t3");
    addRoot(stockFromCanonicalHome, stockLexical, isPrimaryHome);

    const canonicalStockResult = resolvePathThroughSymlinks(stockLexical, cwd);
    if (!canonicalStockResult.ok) {
      return isPrimaryHome ? canonicalStockResult : { ok: true };
    }
    addRoot(canonicalStockResult.resolved, stockLexical, isPrimaryHome);

    if (stockFromCanonicalHome !== stockLexical) {
      const canonicalFromCanonicalHome = resolvePathThroughSymlinks(stockFromCanonicalHome, cwd);
      if (!canonicalFromCanonicalHome.ok) {
        return isPrimaryHome ? canonicalFromCanonicalHome : { ok: true };
      }
      addRoot(canonicalFromCanonicalHome.resolved, stockLexical, isPrimaryHome);
    }
    return { ok: true };
  };

  const primaryResult = addHome(homeDir, true);
  if (!primaryResult.ok) {
    return primaryResult;
  }

  const osUserHome = readOsUserHomeDir();
  if (osUserHome.length > 0 && osUserHome !== homeDir) {
    addHome(osUserHome, false);
  }

  return { ok: true, roots: Array.from(roots.values()) };
}

export interface StockT3HomeCheckOptions {
  readonly homeDir?: string | undefined;
  readonly cwd?: string | undefined;
}

function checkNotStockT3Home(
  candidatePath: string,
  options?: StockT3HomeCheckOptions,
):
  | { readonly ok: true; readonly resolvedPath: string }
  | { readonly ok: false; readonly error: StockT3HomeForbiddenError } {
  const rawHome = options?.homeDir ?? NodeOS.homedir();
  const homeDir = rawHome.trim();
  const cwd = options?.cwd ?? process.cwd();
  const trimmedCandidate = candidatePath.trim();

  if (homeDir.length === 0) {
    return {
      ok: false,
      error: new StockT3HomeForbiddenError({
        candidatePath,
        resolvedPath: trimmedCandidate,
        stockT3Home: "~/.t3",
        reason: "cannot determine home directory",
      }),
    };
  }

  const primaryStockLexical = NodePath.resolve(homeDir, ".t3");
  const expanded = expandLeadingTilde(trimmedCandidate, homeDir);

  const forbiddenRootsResult = collectForbiddenStockRoots(homeDir, cwd);
  if (!forbiddenRootsResult.ok) {
    return {
      ok: false,
      error: new StockT3HomeForbiddenError({
        candidatePath,
        resolvedPath: forbiddenRootsResult.inspectedPath,
        stockT3Home: primaryStockLexical,
        reason: forbiddenRootsResult.reason,
      }),
    };
  }

  const inspection = resolvePathThroughSymlinks(expanded, cwd);
  if (!inspection.ok) {
    return {
      ok: false,
      error: new StockT3HomeForbiddenError({
        candidatePath,
        resolvedPath: inspection.inspectedPath,
        stockT3Home: primaryStockLexical,
        reason: inspection.reason,
      }),
    };
  }

  for (const candidateToCheck of inspection.visited) {
    for (const forbiddenRoot of forbiddenRootsResult.roots) {
      if (isSameOrInside(candidateToCheck, forbiddenRoot.canonical)) {
        return {
          ok: false,
          error: new StockT3HomeForbiddenError({
            candidatePath,
            resolvedPath: inspection.resolved,
            stockT3Home: forbiddenRoot.display,
          }),
        };
      }
    }
  }

  return { ok: true, resolvedPath: inspection.resolved };
}

function checkNoStockSqliteHardlink(
  dbPath: string,
  homeDirOrOptions?: string | StockT3HomeCheckOptions,
): { readonly ok: true } | { readonly ok: false; readonly error: StockT3HomeForbiddenError } {
  const trimmedDbPath = dbPath.trim();
  if (trimmedDbPath === ":memory:") {
    return { ok: true };
  }

  const options =
    typeof homeDirOrOptions === "string" ? { homeDir: homeDirOrOptions } : homeDirOrOptions;
  const rawHome = options?.homeDir ?? NodeOS.homedir();
  const homeDir = rawHome.trim();
  const cwd = options?.cwd ?? process.cwd();

  if (homeDir.length === 0) {
    return {
      ok: false,
      error: new StockT3HomeForbiddenError({
        candidatePath: dbPath,
        resolvedPath: trimmedDbPath,
        stockT3Home: "~/.t3",
        reason: "cannot determine home directory",
      }),
    };
  }

  const primaryStockLexical = NodePath.resolve(homeDir, ".t3");
  const expanded = expandLeadingTilde(trimmedDbPath, homeDir);
  const absoluteDbPath = NodePath.resolve(cwd, expanded);

  const candidateStats: Array<{
    readonly path: string;
    readonly dev: bigint;
    readonly ino: bigint;
  }> = [];

  for (const suffix of SQLITE_FILE_SUFFIXES) {
    const candidateFile = `${absoluteDbPath}${suffix}`;
    try {
      const stat = NodeFS.statSync(candidateFile, { bigint: true });
      candidateStats.push({ path: candidateFile, dev: stat.dev, ino: stat.ino });
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      return {
        ok: false,
        error: new StockT3HomeForbiddenError({
          candidatePath: candidateFile,
          resolvedPath: candidateFile,
          stockT3Home: primaryStockLexical,
          reason: `stat failed (${getErrnoCode(error) ?? "unknown"})`,
        }),
      };
    }
  }

  if (candidateStats.length === 0) {
    return { ok: true };
  }

  const forbiddenRootsResult = collectForbiddenStockRoots(homeDir, cwd);
  if (!forbiddenRootsResult.ok) {
    return {
      ok: false,
      error: new StockT3HomeForbiddenError({
        candidatePath: dbPath,
        resolvedPath: forbiddenRootsResult.inspectedPath,
        stockT3Home: primaryStockLexical,
        reason: forbiddenRootsResult.reason,
      }),
    };
  }

  for (const forbiddenRoot of forbiddenRootsResult.roots) {
    for (const relativeDbPath of STOCK_SQLITE_RELATIVE_PATHS) {
      const stockBasePath = NodePath.join(forbiddenRoot.canonical, relativeDbPath);
      for (const suffix of SQLITE_FILE_SUFFIXES) {
        const stockFile = `${stockBasePath}${suffix}`;
        let stockStat: NodeFS.BigIntStats;
        try {
          stockStat = NodeFS.statSync(stockFile, { bigint: true });
        } catch (error) {
          if (isMissingPathError(error) || !forbiddenRoot.isPrimaryHome) {
            continue;
          }
          return {
            ok: false,
            error: new StockT3HomeForbiddenError({
              candidatePath: dbPath,
              resolvedPath: stockFile,
              stockT3Home: forbiddenRoot.display,
              reason: `stat failed (${getErrnoCode(error) ?? "unknown"})`,
            }),
          };
        }

        if (stockStat.ino === 0n) {
          continue;
        }
        for (const candidate of candidateStats) {
          if (
            candidate.ino !== 0n &&
            candidate.dev === stockStat.dev &&
            candidate.ino === stockStat.ino
          ) {
            return {
              ok: false,
              error: new StockT3HomeForbiddenError({
                candidatePath: candidate.path,
                resolvedPath: stockFile,
                stockT3Home: forbiddenRoot.display,
                reason: "hardlink shares inode with reserved ~/.t3 SQLite file",
              }),
            };
          }
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Rejects any path, relative traversal, direct symlink, nested path inside a
 * symlink, or dangling symlink that equals or lies inside stock `~/.t3`,
 * returning the canonical resolved path. Must run before any `mkdir`, `chmod`,
 * or lock creation.
 */
export function assertNotStockT3HomeSync(
  candidatePath: string,
  options?: StockT3HomeCheckOptions,
): string {
  const result = checkNotStockT3Home(candidatePath, options);
  if (!result.ok) {
    throw result.error;
  }
  return result.resolvedPath;
}

export const assertNotStockT3Home = Effect.fn("devHome.assertNotStockT3Home")(function* (
  candidatePath: string,
  options?: StockT3HomeCheckOptions,
): Effect.fn.Return<string, StockT3HomeForbiddenError> {
  const homeDir = options?.homeDir ?? (yield* HostProcess.HomeDirectory);
  const cwd = options?.cwd ?? (yield* HostProcess.WorkingDirectory);
  const result = checkNotStockT3Home(candidatePath, { homeDir, cwd });
  if (!result.ok) {
    return yield* result.error;
  }
  return result.resolvedPath;
});

/**
 * Rejects any SQLite database or WAL/SHM sidecar file that shares `(dev, ino)`
 * via hardlink with stock `~/.t3`'s SQLite files.
 */
export function assertNoStockSqliteHardlinkSync(
  dbPath: string,
  homeDirOrOptions?: string | StockT3HomeCheckOptions,
): void {
  const result = checkNoStockSqliteHardlink(dbPath, homeDirOrOptions);
  if (!result.ok) {
    throw result.error;
  }
}

export const assertNoStockSqliteHardlink = Effect.fn("devHome.assertNoStockSqliteHardlink")(
  function* (
    dbPath: string,
    options?: StockT3HomeCheckOptions,
  ): Effect.fn.Return<void, StockT3HomeForbiddenError> {
    const homeDir = options?.homeDir ?? (yield* HostProcess.HomeDirectory);
    const cwd = options?.cwd ?? (yield* HostProcess.WorkingDirectory);
    const result = checkNoStockSqliteHardlink(dbPath, { homeDir, cwd });
    if (!result.ok) {
      return yield* result.error;
    }
  },
);

// Match worktrees/<name>; bare repos and GIT_COMMON_DIR need not use a directory named .git.
const pointsAtLinkedWorktree = (gitFileContents: string, path: Path.Path): boolean => {
  const gitdir = gitFileContents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("gitdir:"))
    ?.slice("gitdir:".length)
    .trim();
  if (gitdir === undefined || gitdir.length === 0) {
    return false;
  }
  const segments = path
    .normalize(gitdir.replaceAll("\\", "/"))
    .split(/[/\\]/)
    .filter((segment) => segment.length > 0);
  return segments.length >= 3 && segments.at(-2) === "worktrees";
};

export const resolveGitWorktreePath = Effect.fn("devHome.resolveGitWorktreePath")(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let directory = path.resolve(cwd);
  for (;;) {
    const gitPath = path.join(directory, ".git");
    const info = yield* fileSystem.stat(gitPath).pipe(Effect.option);
    if (Option.isSome(info)) {
      if (info.value.type !== "File") {
        return undefined;
      }
      const contents = yield* fileSystem
        .readFileString(gitPath)
        .pipe(Effect.orElseSucceed(() => ""));
      return pointsAtLinkedWorktree(contents, path) ? directory : undefined;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
});

/**
 * Worktrees use isolated `.hobotnica/dev` state so dev runs never touch
 * production `~/.local/share/hobotnica` or stock `~/.t3`. Deliberately does not
 * require the directory to exist yet.
 */
export const resolveWorktreeHobotnicaHome = Effect.fn("devHome.resolveWorktreeHobotnicaHome")(
  function* (
    cwd: string,
  ): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
    const worktreePath = yield* resolveGitWorktreePath(cwd);
    if (worktreePath === undefined) {
      return undefined;
    }
    const path = yield* Path.Path;
    return path.join(worktreePath, ".hobotnica", "dev");
  },
);

/** Compatibility alias for untouched callers during staged clean-break migration. */
export const resolveWorktreeT3Home = resolveWorktreeHobotnicaHome;
