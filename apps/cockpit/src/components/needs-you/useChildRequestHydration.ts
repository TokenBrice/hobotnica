import type {
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { shallow } from "zustand/vanilla/shallow";

import {
  deriveRuntimeRequestTurnItemId,
  resolveChildActionItemId,
} from "../../state/approvalResolution.ts";
import { rootSession } from "../../state/chatWorkspace.ts";
import { useCockpitStore, type InspectedChildTarget } from "../../state/cockpitStore.ts";
import { resolveProviderIdentityKey } from "../../state/providerOptions.ts";
import { selectChildPendingOperatorActionsForRoot } from "../../state/shellReducer.ts";
import type { CockpitStoreState } from "../../state/store/types.ts";
import { formatCompactModelEffort } from "../../state/subagentDetails.ts";
import type { ThreadPendingOperatorAction } from "../../state/threadSync.ts";
import { useFleetChildShells } from "../../state/useFleetChildShells.ts";

export type ItemLoadState = "ready" | "loading" | "unavailable";

interface ItemFetchRecord {
  readonly status: "loading" | "done" | "missing" | "error";
  readonly error?: string;
}

export interface ChildSubagentProvenance {
  readonly childThreadId: string;
  readonly title: string;
  readonly provider: string | null;
  readonly modelLabel: string | null;
  readonly inspectTarget: InspectedChildTarget;
}

const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];

interface MissingItemTarget {
  readonly cardId: string;
  readonly key: string;
  readonly targetThreadId: string;
  readonly itemId: string;
  readonly isChild: boolean;
}

// Both reducers allocate new action descriptors. Keep the last array while the
// request and item references (and all other descriptor fields) are unchanged.
export function createTrayRowsSelector<Input, Row>(
  read: (state: CockpitStoreState) => Input,
  derive: (input: Input) => readonly Row[],
) {
  let last: Input | undefined;
  let rows: readonly Row[] = [];
  return (state: CockpitStoreState) => {
    const input = read(state);
    if (input === last) return rows;
    const next = derive(input);
    last = input;
    if (next.length !== rows.length || next.some((row, i) => !shallow(row, rows[i]))) rows = next;
    return rows;
  };
}

/**
 * Pending child requests for a tray, plus the turn items its cards still miss. The tray decides
 * which cards are mounted and calls `loadItem` for those only.
 */
export function useChildRequestHydration({
  threadId,
  actions,
  provesAbsence,
  focusSourceThreadId: sourceId,
}: {
  readonly threadId: string;
  readonly actions: readonly ThreadPendingOperatorAction[];
  /** True once synchronized state proves that a request missing from it is gone. */
  readonly provesAbsence: boolean;
  readonly focusSourceThreadId: string | undefined;
}) {
  const snapshotGeneration = useCockpitStore(
    (state) => rootSession(state, threadId).snapshotGeneration,
  );
  const selectChildren = useMemo(
    () =>
      createTrayRowsSelector(
        (state) => state.shell,
        (shell) => selectChildPendingOperatorActionsForRoot(shell, threadId),
      ),
    [threadId],
  );
  const pendingChildren = useCockpitStore(selectChildren);
  const subagents = useCockpitStore((state) =>
    pendingChildren.length ? rootSession(state, threadId).projection?.subagents : undefined,
  );
  const providers = useCockpitStore((state) => (pendingChildren.length ? state.providers : null));
  const subagentSummaries = useCockpitStore((state) =>
    pendingChildren.length
      ? (state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES)
      : EMPTY_SUBAGENT_SUMMARIES,
  );
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);

  const [childItemsByKey, setChildItemsByKey] = useState<
    Readonly<Record<string, WireOrchestrationV2TurnItem | null>>
  >({});
  const [fetchStatusByKey, setFetchStatusByKey] = useState<
    Readonly<Record<string, ItemFetchRecord>>
  >({});
  const attemptedKeysRef = useRef<Set<string>>(new Set());
  const inFlightKeysRef = useRef<Map<string, symbol>>(new Map());

  const needsDetails = actions.some((action) => action.kind !== "secret" && action.item === null);
  const selectRequestRows = useMemo(
    () =>
      createTrayRowsSelector(
        (state) =>
          needsDetails ? rootSession(state, threadId).projection?.visibleTurnItems : undefined,
        (rows) =>
          rows?.filter(
            (row) => row.item.type === "approval_request" || row.item.type === "user_input_request",
          ) ?? [],
      ),
    [threadId, needsDetails],
  );
  const requestRows = useCockpitStore(selectRequestRows);
  const childIds = useMemo(() => pendingChildren.map((child) => child.threadId), [pendingChildren]);
  const childShells = useFleetChildShells(childIds);
  const telemetryIds = useMemo(() => new Set([...childIds, sourceId]), [childIds, sourceId]);
  const telemetry = useCockpitStore(
    useShallow((state) =>
      childIds.length || sourceId
        ? Object.values(state.subagentTelemetryByKey).filter(
            (entry) => entry.childThreadId !== null && telemetryIds.has(entry.childThreadId),
          )
        : [],
    ),
  );

  const parentAudienceIdsByThread = useMemo(() => {
    const ids = new Map<string, Set<string>>();
    for (const entry of telemetry) {
      if (!entry.childThreadId) continue;
      for (const pending of entry.pendingActions) {
        if (pending.audience !== "parent") continue;
        const actions = ids.get(entry.childThreadId) ?? new Set<string>();
        if (pending.requestId) actions.add(pending.requestId);
        if (pending.turnItemId) actions.add(pending.turnItemId);
        ids.set(entry.childThreadId, actions);
      }
    }
    return ids;
  }, [telemetry]);

  const childPendingActions = useMemo(
    () =>
      pendingChildren.filter(
        (child) =>
          child.threadId !== threadId &&
          !parentAudienceIdsByThread.get(child.threadId)?.has(child.id),
      ),
    [parentAudienceIdsByThread, pendingChildren, threadId],
  );

  const childAliasesByThreadId = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const addAlias = (childThreadId: string, alias: string | null | undefined) => {
      if (!alias) return;
      let set = map.get(childThreadId);
      if (!set) {
        set = new Set<string>([childThreadId]);
        map.set(childThreadId, set);
      }
      set.add(alias);
    };

    for (const child of childPendingActions) {
      addAlias(child.threadId, child.threadId);
    }
    for (const sub of subagents ?? []) {
      if (sub.childThreadId) {
        addAlias(sub.childThreadId, sub.id);
      }
    }
    for (const summary of subagentSummaries) {
      if (summary.childThreadId) {
        addAlias(summary.childThreadId, summary.subagentId);
      }
    }
    for (const entry of telemetry) {
      if (entry.childThreadId) {
        addAlias(entry.childThreadId, entry.subagentId);
        addAlias(entry.childThreadId, entry.key);
      }
    }
    return map;
  }, [childPendingActions, subagents, subagentSummaries, telemetry]);

  const childProvenanceByThreadId = useMemo(() => {
    const providerDriverByInstanceId = new Map<string, string>();
    for (const provider of providers ?? []) {
      providerDriverByInstanceId.set(provider.instanceId, provider.driver);
    }

    const telemetryByChildThreadId = new Map<string, (typeof telemetry)[number]>();
    for (const entry of telemetry) {
      if (entry.childThreadId) {
        telemetryByChildThreadId.set(entry.childThreadId, entry);
      }
    }

    const subagentByChildThreadId = new Map<string, NonNullable<typeof subagents>[number]>();
    for (const sub of subagents ?? []) {
      if (sub.childThreadId) {
        subagentByChildThreadId.set(sub.childThreadId, sub);
      }
    }

    const summaryByChildThreadId = new Map<string, WireOrchestrationV2SubagentSummary>();
    for (const summary of subagentSummaries) {
      if (summary.childThreadId) {
        summaryByChildThreadId.set(summary.childThreadId, summary);
      }
    }

    const map = new Map<string, ChildSubagentProvenance>();
    for (const child of childPendingActions) {
      if (map.has(child.threadId)) continue;
      const childShell = childShells[child.threadId];
      const telemetry = telemetryByChildThreadId.get(child.threadId);
      const subagentRecord = subagentByChildThreadId.get(child.threadId);
      const summary = summaryByChildThreadId.get(child.threadId);

      const providerInstanceId =
        telemetry?.providerInstanceId ??
        subagentRecord?.providerInstanceId ??
        summary?.providerInstanceId ??
        childShell?.providerInstanceId ??
        null;
      const driver =
        telemetry?.providerDriver ??
        subagentRecord?.driver ??
        summary?.driver ??
        (providerInstanceId ? (providerDriverByInstanceId.get(providerInstanceId) ?? null) : null);

      const rawModel =
        telemetry?.model ??
        subagentRecord?.model ??
        summary?.model ??
        childShell?.modelSelection?.model ??
        null;

      const rawOrigin = telemetry?.origin ?? summary?.origin ?? subagentRecord?.origin;
      const origin: InspectedChildTarget["origin"] =
        rawOrigin === "provider_native" ? "provider_native" : "app_owned";

      map.set(child.threadId, {
        childThreadId: child.threadId,
        title: child.title,
        provider: resolveProviderIdentityKey(driver, providerInstanceId),
        modelLabel: formatCompactModelEffort(rawModel, null, true),
        inspectTarget: {
          key: telemetry?.key ?? summary?.key ?? child.threadId,
          owningThreadId: telemetry?.owningThreadId ?? threadId,
          subagentId:
            telemetry?.subagentId ?? summary?.subagentId ?? subagentRecord?.id ?? child.threadId,
          childThreadId: child.threadId,
          origin,
        },
      });
    }
    return map;
  }, [
    childPendingActions,
    subagents,
    providers,
    childShells,
    subagentSummaries,
    telemetry,
    threadId,
  ]);

  const ownItemKey = useCallback(
    (itemId: string) => `${threadId}:${snapshotGeneration}:${itemId}`,
    [snapshotGeneration, threadId],
  );

  const ownMissingTargets: ReadonlyArray<MissingItemTarget> = useMemo(
    () =>
      actions.flatMap((action) => {
        if (action.kind === "secret" || action.item !== null) return [];
        const matchingRow = requestRows.find(
          (row) =>
            (row.item.type === "approval_request" || row.item.type === "user_input_request") &&
            row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        return [
          {
            cardId: action.id,
            key: ownItemKey(itemId),
            targetThreadId: threadId,
            itemId,
            isChild: false,
          },
        ];
      }),
    [actions, ownItemKey, requestRows, threadId],
  );

  const childMissingTargets: ReadonlyArray<MissingItemTarget> = useMemo(
    () =>
      childPendingActions.flatMap((child) => {
        const itemId = resolveChildActionItemId(child);
        const key = `${child.threadId}:${itemId}`;
        if (childItemsByKey[key] !== undefined && childItemsByKey[key] !== null) return [];
        return [
          {
            cardId: `child:${child.threadId}:${child.kind}:${child.id}`,
            key,
            targetThreadId: child.threadId,
            itemId,
            isChild: true,
          },
        ];
      }),
    [childItemsByKey, childPendingActions],
  );

  const missingTargets = useMemo(
    () => [...ownMissingTargets, ...childMissingTargets],
    [childMissingTargets, ownMissingTargets],
  );

  const loadItem = useCallback(
    (target: MissingItemTarget, retry = false) => {
      const { key, targetThreadId, itemId, isChild } = target;
      if (inFlightKeysRef.current.has(key) || (!retry && attemptedKeysRef.current.has(key))) {
        return false;
      }
      const request = Symbol();
      inFlightKeysRef.current.set(key, request);
      attemptedKeysRef.current.add(key);

      const isCurrent = () => {
        if (inFlightKeysRef.current.get(key) !== request) return false;
        inFlightKeysRef.current.delete(key);
        // Activity disconnects effects while hidden but retains this tray's state and attempt keys.
        return true;
      };
      void getTurnItem(targetThreadId, itemId).then(
        (result) => {
          if (!isCurrent()) return;
          if (isChild) setChildItemsByKey((prev) => ({ ...prev, [key]: result.item }));
          setFetchStatusByKey((prev) => ({
            ...prev,
            [key]: { status: result.item !== null ? "done" : "missing" },
          }));
        },
        (error: unknown) => {
          if (!isCurrent()) return;
          const message = error instanceof Error ? error.message : String(error);
          setFetchStatusByKey((prev) => ({ ...prev, [key]: { status: "error", error: message } }));
        },
      );
      return true;
    },
    [getTurnItem],
  );

  const handleRetryLoad = (targetThreadId: string, itemId: string, isChild: boolean) => {
    const key = isChild ? `${targetThreadId}:${itemId}` : ownItemKey(itemId);
    if (loadItem({ cardId: "", key, targetThreadId, itemId, isChild }, true)) {
      setFetchStatusByKey((prev) => ({ ...prev, [key]: { status: "loading" } }));
    }
  };

  const resolveLoadInfo = (
    key: string,
    hasItem: boolean,
  ): { readonly state: ItemLoadState; readonly error: string | null } => {
    if (hasItem) return { state: "ready", error: null };
    const record = fetchStatusByKey[key];
    if (record?.status === "missing" || record?.status === "error" || record?.status === "done") {
      return { state: "unavailable", error: record.error ?? null };
    }
    return { state: "loading", error: null };
  };

  const activeChildItemKeySig = childPendingActions
    .map((child) => `${child.threadId}:${resolveChildActionItemId(child)}`)
    .join("\n");
  const activeOwnItemKeySig = ownMissingTargets.map((target) => target.key).join("\n");

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prunes cached child items and fetch tracking once synchronized state proves those requests are gone
  useEffect(() => {
    if (!provesAbsence) return;
    const activeChildKeys = new Set(
      activeChildItemKeySig === "" ? [] : activeChildItemKeySig.split("\n"),
    );
    const activeOwnKeys = new Set(
      activeOwnItemKeySig === "" ? [] : activeOwnItemKeySig.split("\n"),
    );
    for (const key of attemptedKeysRef.current) {
      if (!activeChildKeys.has(key) && !activeOwnKeys.has(key)) {
        attemptedKeysRef.current.delete(key);
      }
    }
    // oxlint-disable-next-line react/set-state-in-effect -- both prunes return the previous state unless a request is gone, so they never cascade
    setChildItemsByKey((prev) => {
      const kept = Object.entries(prev).filter(([key]) => activeChildKeys.has(key));
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
    setFetchStatusByKey((prev) => {
      const kept = Object.entries(prev).filter(
        ([key]) => activeChildKeys.has(key) || activeOwnKeys.has(key),
      );
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
  }, [activeChildItemKeySig, activeOwnItemKeySig, provesAbsence]);
  return {
    childAliasesByThreadId,
    childItemsByKey,
    childPendingActions,
    childProvenanceByThreadId,
    handleRetryLoad,
    loadItem,
    missingTargets,
    ownItemKey,
    parentAudienceIdsByThread,
    requestRows,
    resolveLoadInfo,
  };
}
