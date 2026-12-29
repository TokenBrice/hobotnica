import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { amendTemplateGitRepoCopy, copyTemplateGitRepo } from "./templateGitRepo.ts";

export type ReplayWorkspaceFiles = Readonly<Record<string, string>>;

export interface ReplayWorkspaceOptions {
  /** `false` skips the Git repository, for suites that never run Git against the workspace. */
  readonly initGit?: boolean;
}

// Constant, so every fixture copies the same cached template.
const BASE_FILES = { "README.md": "# fixture\n" };

const writeWorkspaceFiles = Effect.fn("writeWorkspaceFiles")(function* (
  cwd: string,
  files: ReplayWorkspaceFiles,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relativePath, contents] of Object.entries(files)) {
    const filePath = path.join(cwd, relativePath);
    yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fs.writeFileString(filePath, contents);
  }
});

const populateGitWorkspace = Effect.fn("populateGitWorkspace")(function* (
  cwd: string,
  files: ReplayWorkspaceFiles,
) {
  yield* copyTemplateGitRepo(cwd, {
    branch: "main",
    userName: "Hobotnica Test",
    userEmail: "hobotnica-test@example.com",
    commitMessage: "initial",
    files: BASE_FILES,
  });
  if (Object.keys(files).length === 0) return;
  yield* writeWorkspaceFiles(cwd, files);
  // Checkpoint baselines expect a clean working tree.
  yield* amendTemplateGitRepoCopy(cwd);
});

const makeCheckpointWorkspaceEffect = Effect.fn("makeCheckpointWorkspace")(function* (
  fixtureName: string,
  files: ReplayWorkspaceFiles = {},
  { initGit = true }: ReplayWorkspaceOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectory({
    prefix: `hobotnica-orchestrator-v2-${fixtureName}-`,
  });
  return yield* (
    initGit
      ? populateGitWorkspace(cwd, files)
      : writeWorkspaceFiles(cwd, { ...BASE_FILES, ...files })
  ).pipe(
    Effect.as(cwd),
    Effect.onError(() => fs.remove(cwd, { recursive: true }).pipe(Effect.ignore)),
  );
});

const removeCheckpointWorkspaceEffect = Effect.fn("removeCheckpointWorkspace")(function* (
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(cwd, { recursive: true });
});

export const checkpointWorkspace = (
  fixtureName: string,
  files?: ReplayWorkspaceFiles,
  options?: ReplayWorkspaceOptions,
) =>
  Effect.acquireRelease(makeCheckpointWorkspaceEffect(fixtureName, files, options), (cwd) =>
    removeCheckpointWorkspaceEffect(cwd).pipe(Effect.orDie),
  ).pipe(Effect.provide(NodeServices.layer));

export async function makeCheckpointWorkspace(
  fixtureName: string,
  files?: ReplayWorkspaceFiles,
): Promise<string> {
  return await Effect.runPromise(
    makeCheckpointWorkspaceEffect(fixtureName, files).pipe(Effect.provide(NodeServices.layer)),
  );
}
