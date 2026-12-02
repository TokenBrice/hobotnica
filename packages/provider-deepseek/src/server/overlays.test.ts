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
import { makeDeepSeekUsage } from "./usage.ts";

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
      const withUsage = yield* materializeDeepSeekOverlay(home, "read_only", true);
      assert.notEqual(withUsage.hash, first.hash);
      assert.notEqual(withUsage.pluginPath, first.pluginPath);
      assert.notEqual(
        deepSeekAdmission("read_only", true).compatibilityKey,
        deepSeekAdmission("read_only").compatibilityKey,
      );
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

const runPlugin = (fixture: string, enableUsagePatchPlugin = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const cwd = home + "/cwd";
    yield* fs.makeDirectory(cwd);
    const { overlayPath } = yield* materializeDeepSeekOverlay(
      home,
      "supervised",
      enableUsagePatchPlugin,
    );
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
          env: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1", DSH_FIXTURE: fixture },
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
    return frames
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

it.live("executes the generated supervised plugin against Cordis services", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* runPlugin("test-plugin"), [
      slotReady,
      { ...confirmed, sessionId: "resumed" },
    ]);
  }),
);

it.live(
  "counts missing and retried steps, contains FD 3 write errors, and excludes bash children",
  () =>
    Effect.gen(function* () {
      const frames = yield* runPlugin("test-usage-plugin", true);
      const incarnation = frames[0].incarnation;
      assert.match(incarnation, /^[0-9a-f-]{36}$/);
      assert.notEqual((yield* runPlugin("test-usage-plugin", true))[0].incarnation, incarnation);
      const identity = { incarnation, sessionId: "usage-fixture", promptId: "prompt-1" };
      const turn = { ...identity, turn: 1 };
      const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 3 };
      assert.deepEqual(frames, [
        { ...slotReady, incarnation },
        { ...confirmed, sessionId: identity.sessionId },
        { ...turn, kind: "turn_start" },
        { ...turn, kind: "step", step: 1, interrupted: false, usage },
        { ...turn, kind: "step", step: 3, interrupted: true, usage },
        {
          ...turn,
          kind: "turn_end",
          reason: { kind: "aborted" },
          expectedSteps: 4,
          measuredSteps: 2,
          missingUsageSteps: 2,
        },
        { ...identity, kind: "prompt_end", turns: 1, ambiguous: false },
      ]);
    }),
);

it.live("preserves transport config and discards usage when prompt ownership is ambiguous", () =>
  Effect.gen(function* () {
    const [ready, , ...frames] = yield* runPlugin("test-usage-ownership", true);
    for (const [promptId, measuredInput] of [
      ["prompt-1", 100],
      ["prompt-2", 10],
    ] as const) {
      const promptFrames = frames.filter((frame) => frame.promptId === promptId);
      assert.deepEqual(
        promptFrames
          .filter((frame) => frame.kind === "step")
          .map((frame) => frame.usage.inputTokens),
        [measuredInput],
      );
      assert.deepEqual(
        promptFrames.slice(-2).map(({ kind }) => kind),
        ["prompt_ambiguous", "prompt_end"],
      );
      assert.equal(promptFrames.at(-1).ambiguous, true);
      for (const settled of [false, true]) {
        const receiver = makeDeepSeekUsage();
        receiver.setIncarnation(ready.incarnation);
        const tracked = receiver.beginPrompt("usage-fixture", promptId)!;
        for (const frame of promptFrames) {
          if (settled || frame.kind !== "prompt_end") receiver.onFrame(frame);
        }
        assert.isUndefined(tracked.finish(settled && (yield* tracked.awaitEnd)));
      }
    }
  }),
);
