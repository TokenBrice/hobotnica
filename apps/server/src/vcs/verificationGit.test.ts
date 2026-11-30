import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsDriver } from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as VerificationGit from "./verificationGit.ts";

const start = Date.parse("2026-11-01T00:00:00.000Z");
const week = 7 * 24 * 60 * 60 * 1000;
const empty = Effect.succeed(new Set<string>());
const layer = GitVcsDriver.layerVcs.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
);

it.effect("dates pins with the clock and only removes old direct refs by expected OID", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start);
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const temp = yield* fs.makeTempDirectoryScoped();
    const driver = yield* VcsDriver;
    const git = (...args: ReadonlyArray<string>) =>
      driver
        .execute({ cwd: root, args, operation: "verify-ref-test" })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    yield* git("init", "-q");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    const checked = yield* Deferred.make<void>();
    const publish = yield* Deferred.make<void>();
    const pinned = yield* Deferred.make<string>();
    let trackRead = false;
    let inspectProtected = false;
    let move = false;
    let retained = new Set<string>();
    const head = yield* git("rev-parse", "HEAD");
    const verification = yield* VerificationGit.make({
      execute: (input) =>
        Effect.gen(function* () {
          if (move && input.args.includes("update-ref") && input.args.includes("-d")) {
            yield* git("update-ref", input.args.at(-2)!, head);
          }
          const result = yield* driver.execute(input);
          if (trackRead && input.args.includes("for-each-ref"))
            yield* Deferred.succeed(checked, undefined);
          return result;
        }),
    });
    const snapshot = yield* verification.snapshot(root, temp);
    const directory = yield* verification.commonDirectory(root);
    const recording = yield* verification
      .pin(root, snapshot, ({ commitOid }) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(pinned, commitOid);
          yield* Deferred.await(publish);
          retained = new Set([commitOid]);
        }),
      )
      .pipe(Effect.forkScoped);
    const oid = yield* Deferred.await(pinned);
    const ref = `refs/hobotnica/verify/${oid}`;
    assert.equal(
      yield* git("show", "-s", "--format=%at%n%ct", ref),
      `${start / 1000}\n${start / 1000}`,
    );
    assert.deepEqual(yield* verification.prune(directory, start + week, empty), []);
    trackRead = true;
    const sweeping = yield* verification
      .prune(
        directory,
        start + week + 1,
        Effect.sync(() => {
          inspectProtected = true;
          return retained;
        }),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(checked);
    assert.isFalse(inspectProtected);
    yield* Deferred.succeed(publish, undefined);
    yield* Fiber.join(recording);
    assert.deepEqual(yield* Fiber.join(sweeping), []);
    assert.isTrue(inspectProtected);

    yield* git("symbolic-ref", "refs/hobotnica/verify/" + head, ref);
    yield* git("update-ref", "refs/hobotnica/verify/not-a-pin", oid);
    move = true;
    assert.deepEqual(yield* verification.prune(directory, start + week + 1, empty), []);
    assert.equal(yield* git("rev-parse", ref), head);
    yield* git("update-ref", ref, oid);
    move = false;
    assert.deepEqual(yield* verification.prune(directory, start + week + 1, empty), [ref]);
    assert.equal(yield* git("symbolic-ref", "refs/hobotnica/verify/" + head), ref);
    assert.equal(yield* git("rev-parse", "refs/hobotnica/verify/not-a-pin"), oid);
  }).pipe(Effect.provide(layer)),
);
