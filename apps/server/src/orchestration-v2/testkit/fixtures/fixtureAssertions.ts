import { assert } from "@effect/vitest";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserMessageInputIntent,
  ProviderInstanceId,
  type ProviderReplayTranscript,
} from "@hobotnica/contracts";

import type { OrchestratorV2ScenarioResult } from "../OrchestratorScenario.ts";

export function projectionFor(
  result: OrchestratorV2ScenarioResult,
  scenario: string,
): OrchestrationV2ThreadProjection {
  const projections = [...result.projections.values()].filter(
    (projection) => projection.thread.lineage.parentThreadId === null,
  );

  assert.equal(projections.length, 1, `expected one root projection for ${scenario}`);
  const projection = projections[0];
  assert.isDefined(projection, `missing projection for ${scenario}`);
  return projection;
}

export function assertBaseProjection(input: {
  readonly result: OrchestratorV2ScenarioResult;
  readonly transcript: ProviderReplayTranscript;
  readonly runCount: number;
  readonly providerTurnCountAtLeast?: number;
  readonly runStatuses?: ReadonlyArray<OrchestrationV2RunStatus>;
}) {
  const projection = projectionFor(input.result, input.transcript.scenario);

  assert.equal(
    projection.thread.providerInstanceId,
    ProviderInstanceId.make(input.transcript.provider),
  );
  assert.lengthOf(projection.runs, input.runCount);
  assert.isAtLeast(projection.providerThreads.length, 1);
  assert.isAtLeast(
    projection.providerTurns.length,
    input.providerTurnCountAtLeast ?? input.runCount,
    `expected provider turns; runs=${projection.runs.map((run) => `${run.id}:${run.status}`).join(",")}; sessions=${projection.providerSessions.map((session) => `${session.id}:${session.status}`).join(",")}; items=${projection.turnItems.map((item) => (item.type === "error" ? `${item.type}:${item.failure.message}` : item.type)).join(",")}`,
  );
  assert.isAtLeast(input.result.domainEvents.length, 1);
  assert.deepEqual(
    input.result.storedEvents.map((stored) => stored.sequence),
    input.result.storedEvents.map((_, index) => index + 1),
  );
  assert.deepEqual(
    input.result.storedEvents.map((stored) => stored.event.id),
    input.result.domainEvents.map((event) => event.id),
  );

  if (input.runStatuses) {
    assert.deepEqual(
      projection.runs.map((run) => run.status),
      input.runStatuses,
    );
  }
}

export function assertRunOrdinals(
  projection: OrchestrationV2ThreadProjection,
  expectedOrdinals: ReadonlyArray<number>,
) {
  assert.deepEqual(
    projection.runs.map((run) => run.ordinal),
    expectedOrdinals,
  );
}

function assertRunsHaveRootNodes(projection: OrchestrationV2ThreadProjection) {
  for (const run of projection.runs) {
    assert.isNotNull(run.rootNodeId, `run ${run.id} must have a root node`);
    assert.isTrue(
      projection.nodes.some((node) => node.id === run.rootNodeId && node.kind === "root_turn"),
      `run ${run.id} root node must exist`,
    );
  }
}

function assertRootNodesCountForRuns(projection: OrchestrationV2ThreadProjection) {
  const rootNodes = projection.nodes.filter((node) => node.kind === "root_turn");
  assert.isAtLeast(rootNodes.length, projection.runs.length);
  for (const node of rootNodes) {
    assert.equal(node.countsForRun, true, `root node ${node.id} must count for its app run`);
  }
}

function assertProviderTurnsReferenceNodes(projection: OrchestrationV2ThreadProjection) {
  for (const providerTurn of projection.providerTurns) {
    assert.isTrue(
      projection.nodes.some((node) => node.id === providerTurn.nodeId),
      `provider turn ${providerTurn.id} must reference an execution node`,
    );
    assert.isTrue(
      projection.providerThreads.some((thread) => thread.id === providerTurn.providerThreadId),
      `provider turn ${providerTurn.id} must reference a provider thread`,
    );
  }
}

function assertTurnItemsAreOrdered(projection: OrchestrationV2ThreadProjection) {
  const ordinals = projection.turnItems.map((item) => item.ordinal);
  assert.deepEqual(
    ordinals,
    [...ordinals].toSorted((left, right) => left - right),
  );
}

function assertTurnItemsReferenceProjection(projection: OrchestrationV2ThreadProjection) {
  for (const item of projection.turnItems) {
    if (item.runId !== null) {
      assert.isTrue(
        projection.runs.some((run) => run.id === item.runId),
        `turn item ${item.id} must reference an existing run`,
      );
    }
    if (item.nodeId !== null) {
      assert.isTrue(
        projection.nodes.some((node) => node.id === item.nodeId),
        `turn item ${item.id} must reference an existing node`,
      );
    }
    if (item.providerTurnId !== null) {
      assert.isTrue(
        projection.providerTurns.some((turn) => turn.id === item.providerTurnId),
        `turn item ${item.id} must reference an existing provider turn`,
      );
    }
  }
}

export function assertVisibleTurnItemsMirrorLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
) {
  assert.lengthOf(
    projection.visibleTurnItems,
    projection.turnItems.length,
    "non-fork visible turn items must mirror local canonical turn items",
  );

  for (const [index, item] of projection.turnItems.entries()) {
    const visibleItem = projection.visibleTurnItems[index];
    assert.isDefined(visibleItem, `missing visible turn item at position ${index}`);
    assert.equal(visibleItem.position, index);
    assert.equal(visibleItem.visibility, "local");
    assert.equal(visibleItem.sourceThreadId, item.threadId);
    assert.equal(visibleItem.sourceItemId, item.id);
    assert.deepEqual(visibleItem.item, item);
  }
}

function assertMessagesReferenceProjection(projection: OrchestrationV2ThreadProjection) {
  for (const message of projection.messages) {
    if (message.runId !== null) {
      assert.isTrue(
        projection.runs.some((run) => run.id === message.runId),
        `message ${message.id} must reference an existing run`,
      );
    }
    if (message.nodeId !== null) {
      assert.isTrue(
        projection.nodes.some((node) => node.id === message.nodeId),
        `message ${message.id} must reference an existing node`,
      );
    }
  }
}

function assertRuntimeRequestsReferenceProjection(projection: OrchestrationV2ThreadProjection) {
  for (const request of projection.runtimeRequests) {
    const requestNode = projection.nodes.find((node) => node.id === request.nodeId);
    assert.isTrue(
      requestNode !== undefined,
      `runtime request ${request.id} must reference an existing node`,
    );
    if (
      requestNode !== undefined &&
      (request.kind === "command" || request.kind === "file-read" || request.kind === "file-change")
    ) {
      assert.equal(
        requestNode.kind,
        "approval_request",
        `runtime request ${request.id} must reference an approval request node`,
      );
    }
    if (request.providerTurnId !== null) {
      assert.isTrue(
        projection.providerTurns.some((turn) => turn.id === request.providerTurnId),
        `runtime request ${request.id} must reference an existing provider turn`,
      );
    }
  }
}

export function assertSemanticProjectionIntegrity(projection: OrchestrationV2ThreadProjection) {
  assertRunsHaveRootNodes(projection);
  assertRootNodesCountForRuns(projection);
  assertProviderTurnsReferenceNodes(projection);
  assertTurnItemsAreOrdered(projection);
  assertTurnItemsReferenceProjection(projection);
  assertMessagesReferenceProjection(projection);
  assertRuntimeRequestsReferenceProjection(projection);
}

export function assertRunProviderTurnCardinality(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly rootRunCount: number;
  readonly providerTurnCountAtLeast?: number;
}) {
  assert.lengthOf(input.projection.runs, input.rootRunCount);
  assert.isAtLeast(
    input.projection.providerTurns.length,
    input.providerTurnCountAtLeast ?? input.rootRunCount,
  );
}

export function assertNoExtraAppRunsForProviderChildren(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly expectedAppRuns: number;
}) {
  assert.lengthOf(
    input.projection.runs,
    input.expectedAppRuns,
    "provider child activity must not create additional app runs",
  );
}

export function assertProviderNativeSubagentRootTurns(result: OrchestratorV2ScenarioResult) {
  const activity = (statuses: ReadonlyArray<OrchestrationV2ExecutionNode["status"]>) =>
    statuses
      .map((status) => (isOrchestrationV2WorkActive(status) ? "active" : status))
      .filter((status, index, all) => status !== all[index - 1]);
  for (const projection of result.projections.values()) {
    for (const subagent of projection.subagents) {
      if (subagent.origin !== "provider_native" || subagent.childThreadId === null) continue;
      const childThreadId = subagent.childThreadId;
      const child = result.projections.get(childThreadId);
      assert.isDefined(child, `missing child thread for subagent ${subagent.id}`);
      assert.equal(child.thread.creationSource, "provider");
      assert.deepEqual(child.thread.forkedFrom, { type: "node", nodeId: subagent.id });
      assert.lengthOf(child.runs, 0);
      const roots = child.nodes.filter((node) => node.kind === "root_turn");
      assert.isNotEmpty(roots, `child ${childThreadId} must have a root turn`);
      for (const root of roots) assert.isNull(root.runId);

      const runByChildUpdate = new Map<string, string | undefined>();
      for (const event of result.domainEvents) {
        if (event.threadId !== childThreadId) continue;
        const update = `${event.type}:${JSON.stringify(event.payload)}`;
        const storedBy = runByChildUpdate.get(update);
        if (runByChildUpdate.has(update) && storedBy !== event.runId) {
          assert.fail(
            `child ${childThreadId} stored ${event.type} in ${storedBy} and ${event.runId}`,
          );
        }
        runByChildUpdate.set(update, event.runId);
      }

      const rootEvents = result.domainEvents.flatMap((event, index) =>
        event.type === "node.updated" &&
        event.payload.threadId === childThreadId &&
        event.payload.kind === "root_turn"
          ? [{ index, status: event.payload.status }]
          : [],
      );
      const firstItemIndex = result.domainEvents.findIndex(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.threadId === childThreadId &&
          event.payload.type !== "user_message",
      );
      assert.equal(rootEvents[0]?.status, "running");
      if (firstItemIndex !== -1) {
        assert.isBelow(
          rootEvents[0]?.index ?? Infinity,
          firstItemIndex,
          `child ${childThreadId} must be working before its first item`,
        );
      }
      const subagentStatuses = result.domainEvents.flatMap((event) =>
        event.type === "subagent.updated" && event.payload.id === subagent.id
          ? [event.payload.status]
          : [],
      );
      const rootActivity = activity(rootEvents.map((event) => event.status));
      const subagentActivity = activity(subagentStatuses);
      const wokenAfterEnd =
        child.subagents.length > 0 && rootActivity.length > subagentActivity.length;
      assert.deepEqual(
        wokenAfterEnd ? rootActivity.slice(0, subagentActivity.length) : rootActivity,
        subagentActivity,
        `child ${childThreadId} root turn must follow subagent ${subagent.id}`,
      );
      if (wokenAfterEnd) {
        assert.notEqual(rootActivity.at(-1), "active", `child ${childThreadId} must end its turns`);
        const childSubagentIds = new Set(child.subagents.map((nested) => nested.id));
        const nestedEndIndexes = result.domainEvents.flatMap((event, index) =>
          event.type === "subagent.updated" &&
          childSubagentIds.has(event.payload.id) &&
          !isOrchestrationV2WorkActive(event.payload.status)
            ? [index]
            : [],
        );
        const subagentEndIndex = result.domainEvents.findLastIndex(
          (event) =>
            event.type === "subagent.updated" &&
            event.payload.id === subagent.id &&
            !isOrchestrationV2WorkActive(event.payload.status),
        );
        const wakeStarts = rootEvents.filter(
          (event, position) =>
            event.index > subagentEndIndex &&
            isOrchestrationV2WorkActive(event.status) &&
            !isOrchestrationV2WorkActive(rootEvents[position - 1]?.status ?? "completed"),
        );
        assert.isNotEmpty(wakeStarts, `child ${childThreadId} woke without a new turn`);
        assert.isAtMost(
          wakeStarts.length,
          nestedEndIndexes.length,
          `child ${childThreadId} woke more often than its subagents ended`,
        );
        for (const wake of wakeStarts) {
          assert.isTrue(
            nestedEndIndexes.some((endIndex) => endIndex < wake.index),
            `child ${childThreadId} woke before any of its subagents ended`,
          );
        }
      }
    }
  }
}

export function assertExecutionNodeKinds(
  projection: OrchestrationV2ThreadProjection,
  expectedKinds: ReadonlyArray<OrchestrationV2ExecutionNode["kind"]>,
) {
  const kinds = projection.nodes.map((node) => node.kind);
  for (const expectedKind of expectedKinds) {
    assert.include(kinds, expectedKind);
  }
}

export function assertTurnItemTypes(
  projection: OrchestrationV2ThreadProjection,
  expectedTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]>,
) {
  const actualTypes = projection.turnItems.map((item) => item.type);
  for (const expectedType of expectedTypes) {
    assert.include(actualTypes, expectedType);
  }
}

export function assertAssistantTextIncludes(
  projection: OrchestrationV2ThreadProjection,
  expectedText: string,
) {
  assert.isTrue(
    projection.turnItems.some(
      (item) => item.type === "assistant_message" && item.text.includes(expectedText),
    ),
    `expected assistant output to include ${JSON.stringify(expectedText)}`,
  );
}

export function assertRuntimeRequestCounts(
  projection: OrchestrationV2ThreadProjection,
  expected: { readonly total: number; readonly resolved?: number },
) {
  assert.lengthOf(projection.runtimeRequests, expected.total);
  if (expected.resolved !== undefined) {
    assert.equal(
      projection.runtimeRequests.filter((request) => request.status === "resolved").length,
      expected.resolved,
    );
  }
}

function countReplayLabelsWithPrefix(transcript: ProviderReplayTranscript, prefix: string): number {
  return transcript.entries.filter(
    (entry) => entry.type !== "runtime_exit" && (entry.label?.startsWith(prefix) ?? false),
  ).length;
}

export function assertReplayLabelPrefixCount(
  transcript: ProviderReplayTranscript,
  prefix: string,
  expected: number,
) {
  assert.equal(countReplayLabelsWithPrefix(transcript, prefix), expected);
}

export function assertRuntimeRequestKinds(
  projection: OrchestrationV2ThreadProjection,
  expectedKinds: ReadonlyArray<string>,
) {
  assert.deepEqual(
    projection.runtimeRequests.map((request) => request.kind),
    expectedKinds,
  );
}

export function assertAllRuntimeRequestsResolved(projection: OrchestrationV2ThreadProjection) {
  assert.deepEqual(
    projection.runtimeRequests.map((request) => request.status),
    projection.runtimeRequests.map(() => "resolved"),
  );
}

export function assertConversationMessageRoles(
  projection: OrchestrationV2ThreadProjection,
  expectedRoles: ReadonlyArray<string>,
) {
  assert.deepEqual(
    projection.messages.map((message) => message.role),
    expectedRoles,
  );
}

export function assertNoAcpClientFileOrTerminalRequests(transcript: ProviderReplayTranscript) {
  const frames = transcript.entries.flatMap((entry) =>
    entry.type === "runtime_exit"
      ? []
      : [entry.frame as { method?: unknown; params?: { clientCapabilities?: unknown } }],
  );
  assert.deepInclude(
    frames.find((frame) => frame.method === "initialize")?.params?.clientCapabilities ?? {},
    { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    "Hobotnica must not advertise client fs or terminals",
  );
  assert.deepEqual(
    frames.flatMap((frame) =>
      typeof frame.method === "string" && /^(fs|terminal)\//u.test(frame.method)
        ? [frame.method]
        : [],
    ),
    [],
    "the agent must not route file or terminal work through Hobotnica",
  );
}

export function assertUserMessagesInclude(
  projection: OrchestrationV2ThreadProjection,
  expectedTexts: ReadonlyArray<string>,
) {
  for (const expectedText of expectedTexts) {
    assert.isTrue(
      projection.turnItems.some(
        (item) => item.type === "user_message" && item.text.includes(expectedText),
      ),
      `expected user input to include ${JSON.stringify(expectedText)}`,
    );
  }
}

export function assertUserMessageInputIntents(
  projection: OrchestrationV2ThreadProjection,
  expectedIntents: ReadonlyArray<OrchestrationV2UserMessageInputIntent>,
) {
  assert.deepEqual(
    projection.turnItems
      .filter((item) => item.type === "user_message")
      .map((item) => item.inputIntent),
    expectedIntents,
  );
}

export function backgroundNotifications(projection: OrchestrationV2ThreadProjection) {
  return projection.turnItems.flatMap((item) =>
    item.type === "notification"
      ? [{ summary: item.summary, outcome: item.outcome, source: item.source }]
      : [],
  );
}
