import type { OrchestrationV2ThreadProjection } from "@hobotnica/contracts";

import { restoreLocalVisibleTurnItems } from "../orchestrationV2BoundedSnapshot.ts";
import { restoreSnapshotBodies } from "../orchestrationV2DedupedBodies.ts";

/** Undoes both opt-in compactions; bodies carry their own markers, so they need no flag. */
export function boundedSnapshotProjection(snapshot: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly turnItemsOmitLocalVisible?: true | undefined;
}): OrchestrationV2ThreadProjection {
  return restoreSnapshotBodies(
    snapshot.turnItemsOmitLocalVisible === true
      ? restoreLocalVisibleTurnItems(snapshot.projection)
      : snapshot.projection,
  );
}
