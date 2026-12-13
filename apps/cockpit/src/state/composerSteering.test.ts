import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useCockpitStore } from "./cockpitStore.ts";
import {
  classifyDeliveryReceipt,
  classifyStopStatus,
  clearDraftRunAnchor,
  ensureDraftRunAnchor,
  evaluateRunChange,
  getDraftRunAnchor,
  getSentMessageId,
  isSubmissionConsistentWithLiveRun,
  resolveRunIdentity,
  setDraftRunAnchor,
  setSentMessageId,
  shouldBindOrUpgradeAnchor,
} from "./composerSteering.ts";

describe("composerSteering pure helpers", () => {
  beforeEach(() => {
    useCockpitStore.getState().reset();
  });

  it("resolves idle, hydrated active, shell fallback, and unknown active run identities", () => {
    expect(resolveRunIdentity(false, "run-1", "run-2", "att-1")).toEqual({
      phase: "idle",
      runId: null,
      activeAttemptId: null,
    });
    expect(resolveRunIdentity(true, "run-1", "run-2", "att-1")).toEqual({
      phase: "active",
      runId: "run-1",
      activeAttemptId: "att-1",
    });
    expect(resolveRunIdentity(true, null, "run-2", "att-stale")).toEqual({
      phase: "active",
      runId: "run-2",
      activeAttemptId: null,
    });
    expect(resolveRunIdentity(true, null, null)).toEqual({
      phase: "active_unknown",
      runId: null,
      activeAttemptId: null,
    });
  });

  it("detects run ended, replaced, and started while ignoring hydration from active_unknown and unhydrated attempt", () => {
    const idle = resolveRunIdentity(false, null);
    const unknown = resolveRunIdentity(true, null);
    const run1Unhydrated = resolveRunIdentity(true, null, "run-1");
    const run1AttemptA = resolveRunIdentity(true, "run-1", null, "att-a");
    const run1AttemptB = resolveRunIdentity(true, "run-1", null, "att-b");
    const run2 = resolveRunIdentity(true, "run-2", null, "att-2");

    expect(evaluateRunChange(null, run1AttemptA)).toBeNull();
    expect(evaluateRunChange(idle, idle)).toBeNull();
    expect(evaluateRunChange(run1AttemptA, run1AttemptA)).toBeNull();
    expect(evaluateRunChange(unknown, run1AttemptA)).toBeNull();
    expect(evaluateRunChange(run1Unhydrated, run1AttemptA)).toBeNull();
    expect(shouldBindOrUpgradeAnchor(unknown, run1AttemptA)).toBe(true);
    expect(shouldBindOrUpgradeAnchor(run1Unhydrated, run1AttemptA)).toBe(true);
    expect(shouldBindOrUpgradeAnchor(run1AttemptA, run1Unhydrated)).toBe(false);
    expect(shouldBindOrUpgradeAnchor(run1AttemptA, run1AttemptB)).toBe(false);
    expect(shouldBindOrUpgradeAnchor(run1AttemptA, run2)).toBe(false);

    expect(evaluateRunChange(run1AttemptA, idle)).toEqual({
      kind: "run_ended",
      anchoredRunId: "run-1",
      currentRunId: null,
      anchoredAttemptId: "att-a",
      currentAttemptId: null,
    });
    expect(evaluateRunChange(unknown, idle)).toEqual({
      kind: "run_ended",
      anchoredRunId: null,
      currentRunId: null,
      anchoredAttemptId: null,
      currentAttemptId: null,
    });
    expect(evaluateRunChange(run1AttemptA, run2)).toEqual({
      kind: "run_replaced",
      anchoredRunId: "run-1",
      currentRunId: "run-2",
      anchoredAttemptId: "att-a",
      currentAttemptId: "att-2",
    });
    expect(evaluateRunChange(run1AttemptA, run1AttemptB)).toEqual({
      kind: "run_replaced",
      anchoredRunId: "run-1",
      currentRunId: "run-1",
      anchoredAttemptId: "att-a",
      currentAttemptId: "att-b",
    });
    expect(evaluateRunChange(idle, run1AttemptA)).toEqual({
      kind: "run_started",
      anchoredRunId: null,
      currentRunId: "run-1",
      anchoredAttemptId: null,
      currentAttemptId: "att-a",
    });
  });

  it("enforces live run and attempt consistency for steer, restart, queue, and send intents", () => {
    const idle = resolveRunIdentity(false, null);
    const run1AttemptA = resolveRunIdentity(true, "run-1", null, "att-a");
    const run1AttemptB = resolveRunIdentity(true, "run-1", null, "att-b");
    const run2 = resolveRunIdentity(true, "run-2", null, "att-2");

    expect(
      isSubmissionConsistentWithLiveRun({
        intent: "steer",
        anchor: run1AttemptA,
        renderedRun: run1AttemptA,
        liveRun: run1AttemptA,
      }),
    ).toBe(true);

    // Live run replaced before React re-rendered.
    expect(
      isSubmissionConsistentWithLiveRun({
        intent: "steer",
        anchor: run1AttemptA,
        renderedRun: run1AttemptA,
        liveRun: run2,
      }),
    ).toBe(false);

    // Same run ID restarted to a new attempt (e.g. provider switch) before React re-rendered.
    expect(
      isSubmissionConsistentWithLiveRun({
        intent: "steer",
        anchor: run1AttemptA,
        renderedRun: run1AttemptA,
        liveRun: run1AttemptB,
      }),
    ).toBe(false);

    // Same run ID restarted to a new attempt after React re-rendered without review.
    expect(
      isSubmissionConsistentWithLiveRun({
        intent: "steer",
        anchor: run1AttemptA,
        renderedRun: run1AttemptB,
        liveRun: run1AttemptB,
      }),
    ).toBe(false);

    // Live run ended before React re-rendered: never allow steer/restart to fall through to send.
    expect(
      isSubmissionConsistentWithLiveRun({
        intent: "restart",
        anchor: run1AttemptA,
        renderedRun: run1AttemptA,
        liveRun: idle,
      }),
    ).toBe(false);

    // Idle send blocked if a run started in the store before React re-rendered.
    expect(
      isSubmissionConsistentWithLiveRun({
        intent: "send",
        anchor: idle,
        renderedRun: idle,
        liveRun: run1AttemptA,
      }),
    ).toBe(false);

    expect(
      isSubmissionConsistentWithLiveRun({
        intent: "send",
        anchor: idle,
        renderedRun: idle,
        liveRun: idle,
      }),
    ).toBe(true);
  });

  it.each([
    ["Message accepted. Waiting for delivery details.", "accepted", "Accepted"],
    ["Starting as a new turn", "accepted", "Starting"],
    ["Steer pending. Waiting for provider.", "requested", "Waiting"],
    ["Steer requested", "requested", "Requested"],
    ["Interrupt & restart requested", "warn", "Requested"],
    ["Queued to steer when ready", "requested", "Pending"],
    ["Message queued", "confirmed", "Queued"],
    ["Queued turn started", "confirmed", "Delivered"],
    ["Sent as a new turn", "confirmed", "Delivered"],
    ["Run restarted", "confirmed", "Confirmed"],
    ["Run interrupted", "stopped", "Stopped"],
    ["Message cancelled. Delivery unconfirmed.", "failed", "Unconfirmed"],
    ["Message delivery failed", "failed", "Failed"],
    ["Run failed after restart request", "failed", "Failed"],
  ] as const)("classifies delivery receipt %s as %s (%s)", (receipt, phase, stageLabel) => {
    expect(classifyDeliveryReceipt(receipt)).toEqual({ phase, stageLabel });
  });

  it("classifies stop statuses distinctly between waiting and unconfirmed", () => {
    expect(classifyStopStatus("Stopping...")).toEqual({ phase: "warn", stageLabel: "Waiting" });
    expect(classifyStopStatus("Stopping... Waiting for provider.")).toEqual({
      phase: "warn",
      stageLabel: "Waiting",
    });
    expect(classifyStopStatus("Stop unconfirmed. Provider has not responded.")).toEqual({
      phase: "failed",
      stageLabel: "Unconfirmed",
    });
  });

  it("persists anchors and receipts while draft exists, prunes on empty draft, and clears on store reset", () => {
    const run1 = resolveRunIdentity(true, "run-1");
    const run2 = resolveRunIdentity(true, "run-2");
    useCockpitStore.setState({
      activeThreadId: "t1",
      draftsByThreadId: { t1: { text: "keep me", attachments: [] } },
    });

    ensureDraftRunAnchor("t1", run1);
    setSentMessageId("t1", "msg-1");
    expect(getDraftRunAnchor("t1")).toEqual(run1);
    expect(getSentMessageId("t1")).toBe("msg-1");

    // ensureDraftRunAnchor does not overwrite an existing concrete run anchor.
    ensureDraftRunAnchor("t1", run2);
    expect(getDraftRunAnchor("t1")).toEqual(run1);

    // Explicit re-anchor updates it.
    setDraftRunAnchor("t1", run2);
    expect(getDraftRunAnchor("t1")).toEqual(run2);

    // Emptying the draft prunes the anchor automatically while keeping unrelated receipt.
    useCockpitStore.setState({ draftsByThreadId: { t1: { text: "", attachments: [] } } });
    expect(getDraftRunAnchor("t1")).toBeNull();
    expect(getSentMessageId("t1")).toBe("msg-1");

    // Store reset clears both maps cleanly.
    useCockpitStore.getState().reset();
    expect(getSentMessageId("t1")).toBeNull();

    clearDraftRunAnchor("t1");
    expect(getDraftRunAnchor("t1")).toBeNull();
  });
});
