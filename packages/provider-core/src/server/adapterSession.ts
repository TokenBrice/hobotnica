import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import type * as DateTime from "effect/DateTime";

import { strongNativeRef } from "./itemEnvelope.ts";

/** A freshly opened, ready provider session. */
export function providerSessionRecord(input: {
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderSession["capabilities"];
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd,
    model: input.model,
    capabilities: input.capabilities,
    extensionStatuses: [],
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

/** An idle provider thread bound to one native thread; adapters add their own native metadata. */
export function providerThreadRecord(input: {
  readonly id: OrchestrationV2ProviderThread["id"];
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"] | undefined;
  readonly nativeThreadId: string;
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"] | undefined;
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.id,
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: strongNativeRef(input.driver, input.nativeThreadId),
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}
