import type { ShellState } from "./shellReducer.ts";

const normalizeRoot = (value: string) => value.trim().replace(/[\\/]+$/u, "");

export function isScratchProject(
  project: { readonly workspaceRoot: string },
  scratchWorkspaceRoot: string | null | undefined,
): boolean {
  if (!scratchWorkspaceRoot) return false;
  const scratch = normalizeRoot(scratchWorkspaceRoot);
  return scratch.length > 0 && normalizeRoot(project.workspaceRoot) === scratch;
}

/** Counts only threads this client has loaded; the server is the authority on emptiness. */
export function countKnownProjectThreads(
  shell: Pick<ShellState, "threadsById" | "archivedThreadsById">,
  projectId: string,
): number {
  let count = 0;
  for (const thread of Object.values(shell.threadsById)) {
    if (thread.projectId === projectId && thread.deletedAt == null) count += 1;
  }
  for (const thread of Object.values(shell.archivedThreadsById)) {
    if (thread.projectId === projectId && thread.deletedAt == null) count += 1;
  }
  return count;
}

/** The server refuses a non-forced delete of a project that still owns threads. */
export function isProjectNotEmptyError(error: unknown): boolean {
  return error instanceof Error && /\bis not empty\b/iu.test(error.message);
}
