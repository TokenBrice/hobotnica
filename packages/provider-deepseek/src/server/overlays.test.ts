import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import { deepSeekAdmission } from "./admission.ts";
import { materializeDeepSeekOverlay } from "./overlays.ts";

const slotReady = {
  kind: "slot_ready",
  version: 1,
  policy: "supervised",
  preset: "workspace-write",
  gateActive: true,
};
const confirmed = {
  kind: "session_policy",
  sessionId: "resume",
  preset: "workspace-write",
  sandbox: "workspace-write",
  approval: "ask",
  gateActive: true,
};

it.effect("fails on absent readiness and rejects mismatched session policy frames", () =>
  Effect.gen(function* () {
    const opening = deepSeekAdmission("supervised").make();
    const ready = yield* opening.awaitSlotReady!.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("5 seconds");
    assert.include((yield* Fiber.join(ready)).message, "did not confirm its slot policy");
    yield* opening.onFrame(slotReady);
    yield* opening.awaitSlotReady!;
    yield* opening.onFrame({ ...confirmed, approval: "never" });
    const rejected = yield* opening.awaitSessionAdmitted!("resume").pipe(Effect.flip);
    assert.include(rejected.message, "does not match the requested pool");
    yield* opening.onFrame(confirmed);
    yield* opening.awaitSessionAdmitted!("resume");
    yield* opening.onFrame(confirmed);
    assert.include(
      (yield* opening.onFrame({ ...confirmed, approval: "never" }).pipe(Effect.flip)).message,
      "does not match the requested pool",
    );
    yield* opening.onFrame({ ...confirmed, sessionId: "expired" });
    yield* TestClock.adjust("90 seconds");
    const expired = yield* opening.awaitSessionAdmitted!("expired").pipe(
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust("5 seconds");
    assert.include((yield* Fiber.join(expired)).message, "did not confirm the session policy");
  }),
);

it.effect(
  "keeps runtime files private, overwrites regular files, and rejects destination symlinks",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* fs.makeTempDirectoryScoped();
      const realHome = parent + "/real";
      const homeAlias = parent + "/alias";
      yield* fs.makeDirectory(realHome + "/deepseek", { recursive: true });
      yield* fs.symlink(realHome, homeAlias);
      const home = homeAlias + "/deepseek";
      const first = yield* materializeDeepSeekOverlay(home, "read_only");
      const expected = yield* fs.readFileString(first.overlayPath);
      assert.include(expected, "inject: [acpAppStartup, hobotnicaPolicy]");
      assert.include(expected, "defaultPreset: read-only-never");
      assert.include(
        expected,
        "read-only-never:\n        sandbox: read-only\n        approval: never",
      );
      assert.equal((yield* fs.stat(realHome + "/deepseek/runtime")).mode & 0o777, 0o700);
      const target = parent + "/other";
      yield* fs.writeFileString(target, "unchanged");
      yield* fs.writeFileString(first.overlayPath, "outdated");
      assert.deepEqual(yield* materializeDeepSeekOverlay(home, "read_only"), first);
      assert.equal(yield* fs.readFileString(first.overlayPath), expected);
      for (const path of [first.overlayPath, first.pluginPath]) {
        assert.equal((yield* fs.stat(path)).mode & 0o777, 0o600);
      }
      for (const path of [
        first.overlayPath,
        first.pluginPath,
        realHome + "/deepseek/runtime/credentials.yaml",
      ]) {
        yield* fs.remove(path);
        yield* fs.symlink(target, path);
        assert.equal(
          (yield* materializeDeepSeekOverlay(home, "read_only").pipe(Effect.flip))._tag,
          "PrivatePathError",
        );
        assert.equal((yield* fs.lstat(path)).type, "SymbolicLink");
        yield* fs.remove(path);
      }
      assert.equal(yield* fs.readFileString(target), "unchanged");
      yield* fs.remove(realHome + "/deepseek/runtime", { recursive: true });
      yield* fs.symlink(realHome, realHome + "/deepseek/runtime");
      assert.equal(
        (yield* materializeDeepSeekOverlay(home, "read_only").pipe(Effect.flip))._tag,
        "PrivatePathError",
      );
    }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.live("executes the generated supervised plugin against Cordis services", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const cwd = home + "/cwd";
    yield* fs.makeDirectory(cwd);
    const { overlayPath } = yield* materializeDeepSeekOverlay(home, "supervised");
    const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
      ChildProcess.make(
        yield* HostProcess.ExecutablePath,
        [
          new URL("./testFixtures/dsh.mjs", import.meta.url).pathname,
          "--profile",
          "acp",
          "--patch",
          overlayPath,
        ],
        {
          cwd,
          env: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1", DSH_FIXTURE: "test-plugin" },
          extendEnv: false,
          additionalFds: { fd3: { type: "output" } },
        },
      ),
    );
    const [frames, stderr, code] = yield* Effect.all(
      [
        child.getOutputFd(3).pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    assert.equal(code, 0, stderr);
    assert.deepEqual(
      frames
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [slotReady, { ...confirmed, sessionId: "resumed" }],
    );
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
