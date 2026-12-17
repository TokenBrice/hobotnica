import {
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
} from "@hobotnica/contracts";
import { resolveProjectScripts, setupProjectScript } from "@hobotnica/shared/projectScripts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

export const RuntimePolicyV2Error = RuntimePolicyResolveError;
export type RuntimePolicyV2Error = RuntimePolicyResolveError;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

interface RuntimePolicyInput {
  readonly thread: OrchestrationV2AppThread;
  readonly modelSelection: ModelSelection;
  readonly setupScriptRunning?: boolean;
}

export interface RuntimePolicyV2Shape {
  readonly resolveCwd?: (input: RuntimePolicyInput) => Effect.Effect<string, RuntimePolicyV2Error>;
  readonly resolve: (
    input: RuntimePolicyInput,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2RuntimePolicy, RuntimePolicyV2Error>;
}

// A custom policy may override the checkout without exposing a separate directory lookup.
export const resolveRuntimeCwd = (policy: RuntimePolicyV2Shape, input: RuntimePolicyInput) =>
  policy.resolveCwd?.(input) ?? policy.resolve(input).pipe(Effect.map(({ cwd }) => cwd));

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "hobotnica/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;
    const git = yield* Effect.serviceOption(GitVcsDriver);
    const resolveProject = Effect.fn("RuntimePolicyV2.resolveProject")(function* (
      input: RuntimePolicyInput,
    ) {
      const project = yield* projects.get(input.thread.projectId).pipe(
        Effect.catch((cause) =>
          input.thread.worktreePath !== null
            ? Effect.succeedNone
            : Effect.fail(
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
              ),
        ),
        Effect.map(Option.getOrUndefined),
      );
      const cwd = input.thread.worktreePath ?? project?.workspaceRoot;
      if (cwd === undefined) {
        return yield* new RuntimePolicyResolveError({
          projectId: input.thread.projectId,
          providerInstanceId: input.modelSelection.instanceId,
          cause: "Project not found.",
        });
      }
      return { project, cwd };
    });
    return RuntimePolicyV2.of({
      resolveCwd: Effect.fn("RuntimePolicyV2.resolveCwd")((input) =>
        input.thread.worktreePath !== null
          ? Effect.succeed(input.thread.worktreePath)
          : resolveProject(input).pipe(Effect.map(({ cwd }) => cwd)),
      ),
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        const { project, cwd } = yield* resolveProject(input);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const workspace = yield* workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        const defaultBranch = Option.isSome(git)
          ? yield* git.value.resolvePrimaryRemoteName(cwd).pipe(
              Effect.flatMap((remote) => git.value.resolveDefaultBranchName(cwd, remote)),
              Effect.orElseSucceed(() => null),
            )
          : null;
        const saved = yield* settings.getSettings.pipe(
          Effect.option,
          Effect.map(Option.getOrUndefined),
        );
        const scripts =
          project === undefined || saved === undefined
            ? (project?.scripts ?? [])
            : resolveProjectScripts(saved, {
                id: input.thread.projectId,
                scripts: project.scripts,
              });
        const setupScript =
          input.setupScriptRunning === true ? (setupProjectScript(scripts) ?? null) : null;
        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          workspaceContext: {
            projectId: input.thread.projectId,
            threadId: input.thread.id,
            branch: input.thread.branch,
            worktree: input.thread.worktreePath !== null,
            defaultBranch,
            scripts: scripts.map(({ name }) => name),
            ...(setupScript === null || setupScript.stopOnSettle === true
              ? {}
              : { setupScript: setupScript.name }),
          },
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(input.thread.workspaceAccess === undefined
            ? {}
            : { workspaceAccess: input.thread.workspaceAccess }),
        });
      }),
    });
  }),
);
