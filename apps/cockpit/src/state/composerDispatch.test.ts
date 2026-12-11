import { describe, expect, it } from "vite-plus/test";

import {
  makeActiveRun,
  makeCodexProjection,
  makeRunningTurn,
} from "../testUtils/cockpitFixtures.ts";
import { activeMessageAction } from "./composerDispatch.ts";
import { buildMessageDispatch } from "./cockpitHelpers.ts";

describe("active message policy", () => {
  const run = makeActiveRun("thread", "run");
  const draft = { text: "follow up", attachments: [], modelSelection: run.modelSelection };
  const restart = { supportsSteeringByInterruptRestart: true };
  const textOnly = { activeSteeringAcceptsAttachments: false };
  const attachment = { attachments: [{}] };
  const switchProvider = { modelSelection: { instanceId: "other", model: "other" } };
  it.each([
    [restart, {}, "steer"],
    [{ ...restart, supportsActiveSteering: false }, {}, "restart"],
    [{ ...restart, supportsActiveSteering: false, supportsInterrupt: false }, {}, "queue"],
    [{ supportsActiveSteering: false }, {}, "queue"],
    [textOnly, attachment, "queue"],
    [{ ...textOnly, ...restart }, attachment, "restart"],
    [restart, switchProvider, "restart"],
    [{}, switchProvider, "queue"],
    [restart, { text: "/compact" }, "queue"],
    [restart, { text: "/src/a.ts" }, "steer"],
    [restart, { freshContext: true }, "queue"],
    [restart, { outputSchema: {} }, "queue"],
  ] as const)("uses %j with draft %j for %s", (turns, change, expected) => {
    const projection = makeCodexProjection(run.threadId, makeRunningTurn(run, turns));
    expect(activeMessageAction(projection, projection.runs[0]!, { ...draft, ...change })).toBe(
      expected,
    );
  });

  it("falls back to an explicit queue for unknown capabilities, missing turns and schema requests", () => {
    const projection = makeCodexProjection(run.threadId, makeRunningTurn(run));
    for (const missing of [
      { providerSessions: [] },
      { providerTurns: [] },
      { providerThreads: [] },
    ]) {
      expect(activeMessageAction({ ...projection, ...missing }, projection.runs[0]!, draft)).toBe(
        "queue",
      );
    }
    expect(
      buildMessageDispatch(run.threadId, run.id, {
        ...draft,
        freshContext: false,
        intent: "restart",
        outputSchema: { type: "object" },
      }),
    ).toMatchObject({
      outputSchema: { type: "object" },
      explicitQueue: true,
      dispatchMode: { type: "queue_after_active" },
    });
  });
});
