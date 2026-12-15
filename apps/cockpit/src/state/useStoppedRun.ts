import type { WireModelSelection } from "@hobotnica/contracts/cockpitWireTypes";
import { useShallow } from "zustand/react/shallow";
import { rootSession } from "./chatWorkspace.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { resolveResumableRunId } from "./composerDispatch.ts";

export function useStoppedRun(threadId: string | null, selection?: WireModelSelection | null) {
  const resumeStoppedRun = useCockpitStore((state) => state.resumeStoppedRun);
  const resuming = useCockpitStore(
    (state) => threadId !== null && state.resumingThreads.has(threadId),
  );
  const input = useCockpitStore(
    useShallow((state) => {
      if (!threadId || state.serverConfig.config?.drainState?.draining) return null;
      const { projection } = rootSession(state, threadId);
      if (!projection || projection.thread.id !== threadId) return null;
      const { modelSelection, runtimeMode, interactionMode } = projection.thread;
      const provider = state.providers.find(
        (entry) => entry.instanceId === modelSelection.instanceId,
      );
      const sourceRunId = resolveResumableRunId(
        projection,
        provider,
        selection === undefined ? modelSelection : selection,
      );
      return sourceRunId === null
        ? null
        : {
            threadId,
            sourceRunId,
            modelSelection: selection ?? modelSelection,
            runtimeMode,
            interactionMode,
          };
    }),
  );
  return { resuming, resume: input && (() => void resumeStoppedRun(input)) };
}
