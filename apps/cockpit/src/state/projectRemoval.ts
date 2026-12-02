import type { ShellState } from "./shellReducer.ts";

const WINDOWS_ROOT = /^(?:[a-z]:[\\/]|\\\\)/iu;

// POSIX names may end in a literal backslash, so only Windows paths treat `\` as a separator.
function normalizeRoot(value: string): string {
  const trimmed = value.trim();
  if (WINDOWS_ROOT.test(trimmed)) {
    return trimmed.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/u, "") : trimmed;
}

/**
 * Why a project cannot be removed from this client: the built-in No project, or an unknown
 * scratch root while server config loads. The server refuses the No project either way.
 */
export function projectRemovalBlock(
  project: { readonly workspaceRoot: string },
  serverConfig: { readonly scratchWorkspaceRoot?: string | undefined } | null | undefined,
): "built-in" | "loading" | null {
  if (serverConfig == null) return "loading";
  const scratchRoot = serverConfig.scratchWorkspaceRoot;
  if (scratchRoot === undefined || scratchRoot.trim().length === 0) return null;
  return normalizeRoot(project.workspaceRoot) === normalizeRoot(scratchRoot) ? "built-in" : null;
}

/** Whether this client knows of any thread in the project, including older settled ones it has not loaded. */
export function hasKnownProjectThreads(
  shell: Pick<ShellState, "threadsById" | "archivedThreadsById" | "olderSettled">,
  projectId: string,
): boolean {
  for (const threads of [shell.threadsById, shell.archivedThreadsById]) {
    for (const thread of Object.values(threads)) {
      if (thread.projectId === projectId && thread.deletedAt == null) return true;
    }
  }
  return (
    shell.olderSettled?.counts.some((entry) => entry.projectId === projectId && entry.count > 0) ??
    false
  );
}

/** The server refuses a non-forced delete of a project that still owns threads. */
export function isProjectNotEmptyError(error: unknown): boolean {
  return error instanceof Error && /\bis not empty\b/iu.test(error.message);
}
