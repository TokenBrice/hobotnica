interface BoundedSnapshotTurnItemRow<Item> {
  readonly visibility: string;
  readonly sourceThreadId: string;
  readonly item: Item;
}

interface BoundedSnapshotProjection<
  Item = unknown,
  Row extends BoundedSnapshotTurnItemRow<Item> = BoundedSnapshotTurnItemRow<Item>,
> {
  readonly thread: { readonly id: string };
  readonly turnItems: ReadonlyArray<Item>;
  readonly visibleTurnItems: ReadonlyArray<Row>;
}

function isLocalTimelineRow<Item, Row extends BoundedSnapshotTurnItemRow<Item>>(
  projection: Pick<BoundedSnapshotProjection<Item, Row>, "thread">,
  row: Row,
): boolean {
  return row.visibility === "local" || row.sourceThreadId === projection.thread.id;
}

export function omitLocalVisibleTurnItems<
  Item,
  Row extends BoundedSnapshotTurnItemRow<Item>,
  Projection extends BoundedSnapshotProjection<Item, Row>,
>(projection: Projection): Projection | null {
  let omitted = 0;
  for (const row of projection.visibleTurnItems) {
    if (!isLocalTimelineRow(projection, row)) continue;
    // Require object identity so row restoration reproduces the exact entry.
    if (projection.turnItems[omitted] !== row.item) return null;
    omitted += 1;
  }
  if (omitted === 0) return null;
  return { ...projection, turnItems: projection.turnItems.slice(omitted) };
}

/** Restore marked snapshots before reducers or caches see them. */
export function restoreLocalVisibleTurnItems<
  Item,
  Row extends BoundedSnapshotTurnItemRow<Item>,
  Projection extends BoundedSnapshotProjection<Item, Row>,
>(projection: Projection): Projection {
  const local = projection.visibleTurnItems
    .filter((row) => isLocalTimelineRow(projection, row))
    .map((row) => row.item);
  if (local.length === 0) return projection;
  return { ...projection, turnItems: [...local, ...projection.turnItems] };
}
