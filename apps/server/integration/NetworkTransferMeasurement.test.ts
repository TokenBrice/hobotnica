import * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  forkStreamToQueue,
  openMeasuredWsClient,
} from "./NetworkTransferMeasurement.integration.ts";

/** A loopback port that was just free, so nothing listens on it. */
const unboundPort = Effect.callback<number>((resume) => {
  const server = NodeNet.createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as NodeNet.AddressInfo;
    server.close(() => resume(Effect.succeed(port)));
  });
});

// The test clock never advances, so only the socket's own error can end the wait.
it.effect("fails with the socket error when nothing listens on the port", () =>
  Effect.gen(function* () {
    const port = yield* unboundPort;
    const error = yield* openMeasuredWsClient({
      url: `ws://127.0.0.1:${port}/ws`,
      cookie: "",
    }).pipe(Effect.flip);
    assert.equal(error._tag, "TransferSocketOpenError");
    assert.include(String(error.cause), "ECONNREFUSED");
  }).pipe(Effect.scoped),
);

it.effect("ends takers once the subscription stream completes or fails", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const completed = yield* forkStreamToQueue(Stream.empty, scope);
    const done = yield* Effect.exit(Queue.take(completed));
    assert.isTrue(Exit.isFailure(done) && Cause.isDone(Cause.squash(done.cause)));

    const failed = yield* forkStreamToQueue(
      Stream.concat(Stream.succeed("first"), Stream.fail("refused")),
      scope,
    );
    assert.equal(yield* Queue.take(failed), "first");
    assert.equal(yield* Effect.flip(Queue.take(failed)), "refused");
  }).pipe(Effect.scoped),
);
