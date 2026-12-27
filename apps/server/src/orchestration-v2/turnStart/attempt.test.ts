import { assert, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2TurnItem,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";

import { ProjectionStoreReadError } from "../projection/errors.ts";
import { makeAttempt } from "./attempt.ts";

const threadId = ThreadId.make("thread:attempt");
const stopRequest = {
  type: "run_interrupt_request",
  message: "Stopped by the user",
} as OrchestrationV2TurnItem;

// A missed Stop request would leave a stopped run without its result or its reason.
it.effect.each([
  { failures: 2, unpaired: true, reason: "Stopped by the user" },
  { failures: 3, unpaired: false, reason: undefined },
])("reads the recorded Stop again after $failures failed reads", ({ failures, unpaired, reason }) =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const failFirst = <A>(value: A) => {
      const read = { count: 0 };
      const effect = Effect.suspend(() => {
        read.count += 1;
        return read.count <= failures
          ? Effect.fail(
              new ProjectionStoreReadError({ threadId, cause: new Error("database is locked") }),
            )
          : Effect.succeed(value);
      });
      return { read, effect };
    };
    const request = failFirst(true);
    const records = failFirst({ turnItems: [stopRequest] });
    const controls = makeAttempt({
      idAllocator,
      projectionStore: {
        hasUnpairedRunInterruptRequest: () => request.effect,
        getThreadRecords: () => records.effect,
      },
    } as unknown as Parameters<typeof makeAttempt>[0]).makeRunControls({
      threadId,
      runId: RunId.make("run:attempt"),
      attemptId: RunAttemptId.make("attempt:attempt"),
      rootNodeId: NodeId.make("node:attempt"),
      providerThreadId: ProviderThreadId.make("provider-thread:attempt"),
      runOrdinal: 1,
      worktreePath: null,
      inheritedBackgroundTurnItems: [],
    });

    assert.equal(yield* controls.hasUnpairedRunInterruptRequest(), unpaired);
    assert.equal(yield* controls.loadRunInterruptReason(), reason);
    assert.deepEqual([request.read.count, records.read.count], [3, 3]);
  }).pipe(Effect.provide(IdAllocator.layer)),
);
