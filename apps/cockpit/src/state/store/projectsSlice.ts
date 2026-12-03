import type { WireProjectCloneSnapshot } from "@hobotnica/contracts/cockpitWireTypes";

import { newClientId } from "../cockpitHelpers.ts";
import type { ShellState } from "../shellReducer.ts";
import type { StoreContext } from "./context.ts";
import { KeyedRpcStreamPool } from "./keyedRpcStreamPool.ts";
import type { CockpitStoreState } from "./types.ts";

const PROJECT_CLONES_KEY = "clones";

/** Project removal and the shared project-clone progress stream. */
export function createProjectsSlice(
  ctx: StoreContext,
  forgetRemovedProjects: (before: ShellState, projectIds: ReadonlySet<string>) => void,
) {
  const { set, get } = ctx;
  const projectClones = new KeyedRpcStreamPool<"subscribeProjectClones", number>({
    tag: "subscribeProjectClones",
    getClient: () => ctx.runtime.rpcClient,
    payload: () => ({}),
    replaceLive: false,
    keepDesiredOnError: true,
    dropDesiredOnEnd: false,
    onReportableError: (error) => ctx.reportError(error.message),
    handlers: () => ({
      onValue: (snapshots) => {
        const projectClonesById: Record<string, WireProjectCloneSnapshot> = {};
        for (const snapshot of snapshots) projectClonesById[snapshot.projectId] = snapshot;
        set({ projectClonesById });
      },
    }),
  });

  const actions: Pick<
    CockpitStoreState,
    "deleteProject" | "subscribeProjectClones" | "unsubscribeProjectClones" | "startProjectClone"
  > = {
    deleteProject: async (projectId, options) => {
      const epoch = ctx.runtime.epoch;
      const before = get().shell;
      await ctx.call("projects.mutate", {
        type: "project.delete",
        commandId: newClientId("cmd"),
        projectId,
        ...(options?.force === true ? { force: true } : {}),
      });
      if (epoch === ctx.runtime.epoch) forgetRemovedProjects(before, new Set([projectId]));
    },

    subscribeProjectClones: () => projectClones.retain(PROJECT_CLONES_KEY),
    unsubscribeProjectClones: () => projectClones.release(PROJECT_CLONES_KEY),

    startProjectClone: async (input) => {
      const client = ctx.client();
      const epoch = ctx.runtime.epoch;
      if (!projectClones.desired.has(PROJECT_CLONES_KEY)) {
        projectClones.desired.set(PROJECT_CLONES_KEY, 1);
      }
      projectClones.attach(PROJECT_CLONES_KEY);
      const result = await client.callUnary("projectClone.start", input);
      if (epoch === ctx.runtime.epoch) {
        set((state) => {
          if (result.projectId in state.projectClonesById) return state;
          return {
            projectClonesById: {
              ...state.projectClonesById,
              [result.projectId]: {
                projectId: result.projectId,
                remoteUrl: result.remoteUrl,
                destinationPath: result.cwd,
                repository: result.repository,
                phase: "running",
                stage: "connecting",
                percent: null,
                detail: null,
                error: null,
                startedAt: input.createdAt,
                endedAt: null,
                sequence: 0,
              },
            },
          };
        });
      }
      return result;
    },
  };

  return { actions, projectClones };
}
