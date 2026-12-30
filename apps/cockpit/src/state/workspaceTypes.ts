// Declared below the store: `store/types.ts` and the modules it types both need these, so neither may own them.

export type SynapticLens = "constellation" | "synapse" | "council" | "triage" | "grid";

export type HalfTileMode = "orchestrate" | "inspect";

export type FleetFilterMode = "active" | "all" | "failed" | "attention";

export interface RosterSourceAgent {
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
}

export interface InspectedChildTarget {
  readonly key: string;
  readonly owningThreadId: string;
  readonly subagentId: string;
  readonly childThreadId: string | null;
  readonly origin: "app_owned" | "provider_native";
}

export type PaneId = string | null;
export type PaneCount = 1 | 2 | 3;

export interface FocusReturn {
  readonly target: InspectedChildTarget | null;
  readonly halfTileMode: HalfTileMode;
}

export interface ChatWorkspace {
  readonly libraryPinned?: boolean;
  readonly fleetDrawer?: boolean;
  readonly stagePinned?: boolean;
  readonly order: readonly PaneId[];
  readonly recent: readonly PaneId[];
  readonly count: PaneCount;
  readonly focus: boolean;
  /** Panels requested during Focus are independent of the saved split layout. */
  readonly focusStageOpen?: boolean;
  /** Fleet asked for during Focus; inspecting or dismissing a child never toggles it. */
  readonly focusFleetOpen?: boolean;
  /** The inspection Focus hid on entry; leaving Focus directly brings it back. */
  readonly focusReturn?: FocusReturn;
  readonly replacement: { readonly threadId: PaneId } | null;
}
