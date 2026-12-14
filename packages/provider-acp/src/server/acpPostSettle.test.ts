import { assert, describe, it } from "@effect/vitest";
import { acpPostSettleContinuationOfferEvidence } from "./acpPostSettle.ts";

describe("acpPostSettleContinuationOfferEvidence", () => {
  const sessionId = "session-wake-offer";

  it("does not offer on a normalized monitor start ACK despite raw completed status", () => {
    const monitorStartAck = {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-monitor",
        title: "Tool",
        status: "completed",
        kind: "other",
        content: [],
        locations: [],
        rawInput: { variant: "Monitor", description: "stream test" },
        rawOutput: {
          type: "Monitor",
          taskId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          timeoutMs: 60000,
        },
      },
    } as const;
    assert.isTrue(acpPostSettleContinuationOfferEvidence(monitorStartAck));
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence(monitorStartAck, {
        normalizeToolCall: (toolCall) => ({ ...toolCall, status: "inProgress" }),
      }),
    );
  });
  it("offers on a reply that only mentions monitor markup, not on monitor chatter", () => {
    const reply = (text: string) =>
      ({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      }) as const;
    assert.isTrue(acpPostSettleContinuationOfferEvidence(reply("<monitor-event> tags wrap it")));
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence(
        reply('<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">line</monitor-event>'),
      ),
    );
  });
});
