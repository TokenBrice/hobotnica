import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import { hashWorkerInvocationId, makeWorkerToolCallGuard } from "./WorkerToolCalls.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";

it.live("blocks an ambiguous PR response across a restart and admits an idempotent read", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const before = makeWorkerToolCallGuard(store)("thread-credential", "run-1");
    const respond = PullRequestsToolkit.tools.pull_request_respond;
    const read = PullRequestsToolkit.tools.pull_request_read;
    let posts = 0;
    let reads = 0;
    const post = (guard: typeof before, payload: unknown, id: string | number = 1) =>
      guard(respond.name, payload, respond.annotations, hashWorkerInvocationId(id)).pipe(
        Effect.tap((allowed) =>
          Effect.sync(() => {
            if (allowed) posts++;
          }),
        ),
      );
    const fetch = (guard: typeof before) =>
      guard(read.name, { thread: "thread-1" }, read.annotations, undefined).pipe(
        Effect.tap((allowed) =>
          Effect.sync(() => {
            if (allowed) reads++;
          }),
        ),
      );
    assert.isTrue(yield* post(before, { body: "one reply", reviewId: 8 }));
    assert.isFalse(yield* post(before, { reviewId: 8, body: "one reply" }));
    assert.isTrue(yield* fetch(before));

    const after = makeWorkerToolCallGuard(store)("thread-credential", "run-1");
    assert.isFalse(yield* post(after, { reviewId: 8, body: "one reply" }));
    assert.equal(posts, 1);
    assert.match(hashWorkerInvocationId(1)!, /^[a-f0-9]{64}$/u);
    assert.notEqual(hashWorkerInvocationId(1), hashWorkerInvocationId("1"));
    assert.isTrue(yield* post(after, { body: "one reply", reviewId: 8 }, "1"));
    assert.equal(posts, 2);
    assert.isFalse(yield* after(respond.name, {}, respond.annotations, undefined));
    assert.isTrue(yield* fetch(after));
    assert.equal(reads, 2);
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.layerTest("/example", { prefix: "hb-worker-tool-calls-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
