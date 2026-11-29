import type {
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";

export interface AdoptedWorkerThread {
  readonly providerSessionId: ProviderSessionId;
  readonly startedRunIds: ReadonlySet<RunId>;
  readonly writtenResponses: ReadonlySet<RuntimeRequestId>;
}

export const AdoptedWork = Context.Reference<ReadonlyMap<ThreadId, AdoptedWorkerThread>>(
  "hobotnica/provider/worker/AdoptedWork/AdoptedWork",
  { defaultValue: () => new Map() },
);

export const FencedWorkerInstances = Context.Reference<ReadonlySet<ProviderInstanceId>>(
  "hobotnica/provider/worker/AdoptedWork/FencedWorkerInstances",
  { defaultValue: () => new Set() },
);
