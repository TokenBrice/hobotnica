import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { LiveStreamBufferError } from "../lib/LiveStreamBudget.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSinkTestkit from "./EventSink.testkit.ts";
import * as EventStoreTestkit from "./EventStore.testkit.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { events as testEvents, threadFixture } from "./testkit/OrchestrationBuilders.ts";

export const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);
export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const layerDatabase = SqliteTestkit.layerMemoryFreshMigrations;
const layerEventStoreProvided = EventStoreTestkit.layer.pipe(Layer.provideMerge(layerDatabase));
const layerProjectionStoreProvided = ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase));
export const layerStoresProvided = Layer.mergeAll(
  layerDatabase,
  layerEventStoreProvided,
  layerProjectionStoreProvided,
);
const layerEventSinkProvided = EventSinkTestkit.layer.pipe(Layer.provide(layerStoresProvided));
export const layerEffectOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
export const layerCommandReceiptStoreProvided = CommandReceiptStore.layer.pipe(
  Layer.provide(layerDatabase),
);
export const layerIsolatedOutbox = Layer.fresh(
  EffectOutbox.layer.pipe(Layer.provideMerge(layerDatabase)),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerDatabase),
);
const layerProjectionReplayProvided = ProjectionReplay.layer.pipe(
  Layer.provide(layerStoresProvided),
);
export const layerTest = Layer.mergeAll(
  layerStoresProvided,
  layerEventSinkProvided,
  layerEffectOutboxProvided,
  layerCommandReceiptStoreProvided,
  IdAllocator.layer,
  layerProjectionMaintenanceProvided,
  layerProjectionReplayProvided,
);

export const providerInstanceId = ProviderInstanceId.make("codex");
export const providerDriver = ProviderDriverKind.make("codex");
export const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

export function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return threadFixture({
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: `Thread ${threadId}`,
    providerInstanceId,
    modelSelection,
    createdAt: now,
  });
}

export function threadCreatedEvent(input: {
  readonly id: string;
  readonly thread: OrchestrationV2AppThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent {
  return testEvents.threadCreated({
    id: input.id,
    threadId: input.thread.id,
    providerInstanceId,
    occurredAt: input.now,
    payload: input.thread,
  });
}
