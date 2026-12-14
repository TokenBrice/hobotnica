import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as EventStore from "./EventStore.ts";

export const layer: Layer.Layer<EventStore.EventStoreV2, never, SqlClient.SqlClient> =
  EventStore.layerFromOrchestrationEventStore.pipe(Layer.provide(OrchestrationEventStore.layer));
