import { assert, it } from "@effect/vitest";
import { ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { assertThreadLockHeld, threadLockHeld, trackThreadLocks } from "./context.ts";

it.effect("asserts a parent lock from under its child's lock, only while it is held", () =>
  Effect.gen(function* () {
    const locks = trackThreadLocks(yield* ThreadCommandExecutor.ThreadCommandExecutor);
    const parent = ThreadId.make("thread:lock-parent");
    const child = ThreadId.make("thread:lock-child");
    const writeParent = Effect.exit(assertThreadLockHeld(parent));

    assert.isTrue(
      Exit.isSuccess(yield* locks.withLock(parent, locks.withLock(child, writeParent))),
    );
    assert.isTrue(Exit.isFailure(yield* locks.withLock(child, writeParent)));
    assert.isFalse(yield* threadLockHeld(parent));
  }).pipe(Effect.provide(ThreadCommandExecutor.layer)),
);
