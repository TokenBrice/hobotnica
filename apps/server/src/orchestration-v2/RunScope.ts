import {
  NodeId,
  type OrchestrationV2CheckpointScope,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

export const ROOT_RUN_SCOPE_NAME = "root";

export class RunScopePrepareError extends Schema.TaggedError<RunScopePrepareError>()(
  "RunScopePrepareError",
  {
    threadId: ThreadId,
    runId: RunId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to prepare root run scope for run ${this.runId}.`;
  }
}

export const makeRootRunScope = Effect.fn("RunScope.makeRootRunScope")(function* (input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly cwd: string;
  readonly createdAt: DateTime.Utc;
}) {
  const scopeId = yield* input.idAllocator.allocate
    .checkpointScope({
      threadId: input.threadId,
      name: ROOT_RUN_SCOPE_NAME,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new RunScopePrepareError({
            threadId: input.threadId,
            runId: input.runId,
            cause,
          }),
      ),
    );
  return {
    id: scopeId,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.rootNodeId,
    parentScopeId: null,
    providerThreadId: input.providerThreadId,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: input.cwd,
    createdAt: input.createdAt,
  } satisfies OrchestrationV2CheckpointScope;
});

// The registry reads an unreadable repository as none; ask Git again so that fails here.
export const isGitRepository = Effect.fn("RunScope.isGitRepository")(function* (cwd: string) {
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  if ((yield* vcsRegistry.detect({ cwd, requestedKind: "git" })) !== null) return true;
  const git = yield* vcsRegistry.get("git");
  return (yield* git.detectRepository(cwd)) !== null;
});
