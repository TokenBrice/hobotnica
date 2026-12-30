import { type ThreadId, TurnItemId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { encodeThreadHistoryCursor } from "../threadHistoryPaging.ts";
import { type PayloadRow, decodeTurnItemPayload } from "./helpers.ts";
import type { ReadSupport } from "./readSupport.ts";

type Deps = Pick<ReadSupport, "isolateDisplayRow">;

export type CanonicalItemRow = PayloadRow & {
  readonly turn_item_id: string;
  readonly work_last_id?: string | null;
  readonly work_last_ordinal?: number | null;
  readonly work_item_count?: number | null;
};

/** Decodes stored turn items, with the deferred work a window row stands for. */
export const makeCanonicalItemDecoder =
  ({ isolateDisplayRow }: Deps) =>
  (threadId: ThreadId, isolateUnreadable: boolean) =>
    // Decode items once for cohort ids and projection; repeated parsing duplicates retained tool output.
    Effect.fnUntraced(function* (row: CanonicalItemRow) {
      const decoded = decodeTurnItemPayload(row.payload_json);
      const item = !isolateUnreadable
        ? yield* decoded
        : yield* isolateDisplayRow(decoded, {
            threadId,
            itemId: row.turn_item_id,
            record: "turn item",
          });
      if (item === null) return null;
      return row.work_last_id == null ||
        row.work_item_count == null ||
        row.work_last_ordinal == null
        ? item
        : {
            ...item,
            deferredWork: {
              cursor: encodeThreadHistoryCursor({
                snapshotSequence: 0,
                sourceThreadId: threadId,
                sourceItemId: TurnItemId.make(row.work_last_id),
                position: row.work_last_ordinal,
                inclusive: true,
              }),
              itemCount: row.work_item_count,
              lastOrdinal: row.work_last_ordinal,
            },
          };
    });

export type DecodeCanonicalItem = ReturnType<ReturnType<typeof makeCanonicalItemDecoder>>;
