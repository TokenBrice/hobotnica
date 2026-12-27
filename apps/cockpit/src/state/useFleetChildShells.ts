import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import { useCockpitStore } from "./cockpitStore.ts";
import type { ShellState } from "./shellReducer.ts";

type FleetChild = string | { readonly childThreadId: string | null };
const EMPTY_CHILDREN: ShellState["threadsById"] = Object.freeze(Object.create(null));

export function useFleetChildShells(agents: readonly FleetChild[]): ShellState["threadsById"] {
  const ids = useMemo(() => {
    const children = new Set<string>();
    for (const agent of agents) {
      const id = typeof agent === "string" ? agent : agent.childThreadId;
      if (id) children.add(id);
    }
    return children;
  }, [agents]);

  return useCockpitStore(
    useShallow((state) => {
      let children: Record<string, WireOrchestrationV2ThreadShell> | undefined;
      for (const id of ids) {
        const child = state.shell.threadsById[id];
        if (child) {
          children ??= Object.create(null) as Record<string, WireOrchestrationV2ThreadShell>;
          children[id] = child;
        }
      }
      return children ?? EMPTY_CHILDREN;
    }),
  );
}
