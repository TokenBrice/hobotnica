import type { AcpAdapterV2Options } from "@hobotnica/provider-acp/server/adapter";
import * as Effect from "effect/Effect";

export function makeAcpSnapshotOracle() {
  type ReadSnapshot = Parameters<
    NonNullable<NonNullable<AcpAdapterV2Options["testHooks"]>["onSnapshotState"]>
  >[0];
  let readSnapshot: ReadSnapshot | undefined;
  return {
    onSnapshotState: (read: ReadSnapshot) => {
      readSnapshot = read;
    },
    read: Effect.suspend(
      () => readSnapshot ?? Effect.die("ACP session has no snapshot state"),
    ).pipe(
      Effect.map((state) => ({
        messages: state.order.flatMap((key) => {
          const message = state.messages.get(key);
          return message === undefined ||
            (message.text.trim().length === 0 && message.attachments.length === 0)
            ? []
            : [message];
        }),
        reasoningMessageIds: [...state.reasoningIds],
      })),
    ),
  };
}
