import type { OrchestrationV2ClientThreadProjection } from "@hobotnica/contracts";

import { restoreLocalVisibleTurnItems } from "../orchestrationV2BoundedSnapshot.ts";
import { restoreSnapshotBodies } from "../orchestrationV2DedupedBodies.ts";

/** Undoes both opt-in compactions; bodies carry their own markers, so they need no flag. */
export function boundedSnapshotProjection(snapshot: {
  readonly projection: OrchestrationV2ClientThreadProjection;
  readonly turnItemsOmitLocalVisible?: true | undefined;
}): OrchestrationV2ClientThreadProjection {
  return restoreSnapshotBodies(
    snapshot.turnItemsOmitLocalVisible === true
      ? restoreLocalVisibleTurnItems(snapshot.projection)
      : snapshot.projection,
  );
}
