import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { copyTemplateGitRepo } from "./templateGitRepo.ts";

export type ReplayWorkspaceFiles = Readonly<Record<string, string>>;

const makeCheckpointWorkspaceEffect = Effect.fn("makeCheckpointWorkspace")(function* (
  fixtureName: string,
  files: ReplayWorkspaceFiles = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectory({
    prefix: `hobotnica-orchestrator-v2-${fixtureName}-`,
  });
  return yield* copyTemplateGitRepo(cwd, {
    branch: "main",
    userName: "Hobotnica Test",
    userEmail: "hobotnica-test@example.com",
    commitMessage: "initial",
    files: { "README.md": `# ${fixtureName}\n`, ...files },
  }).pipe(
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

export const checkpointWorkspace = (fixtureName: string, files?: ReplayWorkspaceFiles) =>
  Effect.acquireRelease(makeCheckpointWorkspaceEffect(fixtureName, files), (cwd) =>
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
