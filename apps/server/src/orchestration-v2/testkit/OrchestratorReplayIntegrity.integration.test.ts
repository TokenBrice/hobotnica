import { assert, describe, it } from "@effect/vitest";
import type { ProviderReplayEntry, ProviderReplayTranscript } from "@hobotnica/contracts";
import { materializeReplayTranscriptWorkspace } from "@hobotnica/provider-testing/replayTranscript";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { AcpRegistryOrchestratorReplayHarness } from "../Adapters/AcpRegistryAdapterV2.testkit.ts";
import { ClaudeOrchestratorReplayHarness } from "../Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../Adapters/CodexAdapterV2.testkit.ts";
import {
  findReplayFixture,
  type ReplayFixtureCase,
  runReplayFixture,
} from "./ProviderReplayFixtures.ts";

const HARNESSES = {
  codex: CodexOrchestratorReplayHarness,
  claudeAgent: ClaudeOrchestratorReplayHarness,
  acpRegistry: AcpRegistryOrchestratorReplayHarness,
};
type Driver = keyof typeof HARNESSES;
const DRIVERS = ["codex", "claudeAgent", "acpRegistry"] as const;

const replayFailure = Effect.fn("replayIntegrity.failure")(function* (
  fixtureName: string,
  driverName: Driver,
  transformTranscript: NonNullable<ReplayFixtureCase["transformTranscript"]>,
) {
  const fixture = findReplayFixture(fixtureName);
  const driver = fixture?.providers.find((provider) => provider.driver === driverName);
  if (fixture === undefined || driver === undefined) {
    return yield* Effect.die(new Error(`Missing fixture ${fixtureName}/${driverName}`));
  }
  const input = {
    fixtureName,
    buildInput: fixture.buildInput,
    driver,
    transformTranscript,
    materializeWorkspace: (transcript: ProviderReplayTranscript, workspace: string) =>
      Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
  };
  const exit = yield* Effect.exit(
    driverName === "codex"
      ? runReplayFixture({ ...input, harness: HARNESSES.codex })
      : driverName === "claudeAgent"
        ? runReplayFixture({ ...input, harness: HARNESSES.claudeAgent })
        : runReplayFixture({ ...input, harness: HARNESSES.acpRegistry }),
  );
  if (Exit.isSuccess(exit)) return assert.fail(`${driverName} accepted the altered transcript`);
  return Cause.pretty(exit.cause);
});

/** The last request the simple fixture records: the one that starts its turn. */
const TURN_REQUEST = {
  codex: "turn/start",
  claudeAgent: "prompt.offer:1",
  acpRegistry: "session.prompt",
} satisfies Record<Driver, string>;

const MISMATCH = /did not match replay cursor|Unexpected outbound ACP frame/;

const isTurnRequest = (driver: Driver, entry: ProviderReplayEntry) =>
  entry.type === "expect_outbound" && entry.label === TURN_REQUEST[driver];

describe("replay integrity", () => {
  it.effect.each(DRIVERS)("fails %s when a recorded request is never sent", (driver) =>
    Effect.gen(function* () {
      const failure = yield* replayFailure("simple", driver, (transcript) => {
        const unsent = transcript.entries.filter((entry) => isTurnRequest(driver, entry));
        assert.lengthOf(unsent, 1);
        const exitIndex = transcript.entries.findIndex((entry) => entry.type === "runtime_exit");
        return { ...transcript, entries: transcript.entries.toSpliced(exitIndex, 0, ...unsent) };
      });
      assert.match(failure, /unconsumed|did not consume all frames/);
    }),
  );

  // The scenario clock stands still, so only the mismatch can end the wait before its deadline.
  it.effect.each(DRIVERS)("ends the wait of a %s scenario at the first mismatch", (driver) =>
    Effect.gen(function* () {
      const failure = yield* replayFailure("simple", driver, (transcript) => ({
        ...transcript,
        entries: transcript.entries.map((entry) =>
          isTurnRequest(driver, entry) && entry.type === "expect_outbound"
            ? { ...entry, frame: { unexpected: "request" } }
            : entry,
        ),
      }));
      assert.match(failure, MISMATCH);
      assert.notInclude(failure, "Invalid orchestrator scenario step");
    }),
  );

  it.effect("ends a gated scenario whose replay can no longer reach the gate", () =>
    Effect.gen(function* () {
      // Unless a run renames it, this borrowed transcript expects another scenario's thread title.
      const failure = yield* replayFailure(
        "queued_cancelled_while_active",
        "codex",
        (transcript) => transcript,
      );
      assert.match(failure, MISMATCH);
      assert.notInclude(failure, "Invalid orchestrator scenario step");
    }),
  );
});
