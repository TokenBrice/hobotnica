import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import type * as EventStore from "./EventStore.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

export const layer: Layer.Layer<
  EventSink.EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = EventSink.layerFromStores.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
      ThreadViewers.layer,
    ),
  ),
);
