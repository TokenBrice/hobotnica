import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { commands } from "./testkit/OrchestrationBuilders.ts";
import { makeStubAdapter } from "../testUtils/layers.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = makeStubAdapter("No provider process needed for guest attribution");
const layerTest = ProviderReplayHarness.replayHarnessLayer("guest-attribution", [adapter]);

const threadId = ThreadId.make("thread:guest-attribution");
const guestMessageId = GuestMessageId.make("guest-message:one");

const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(
    commands.threadCreate({
      commandId: CommandId.make("create-guest-attribution"),
      threadId,
      projectId: ProjectId.make("project:guest-attribution"),
      title: "Review me",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
    }),
  );
  return orchestrator;
});

it.effect("drops guest attribution that a client sends on its own message", () =>
  Effect.gen(function* () {
    const orchestrator = yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("owner-message"),
        threadId,
        messageId: MessageId.make("owner-message"),
        text: "Mine",
        context: { version: 1, records: [], guest: { guestMessageId, name: "Sam", text: "Mine" } },
        dispatchMode: { type: "defer_start" },
      }),
    );
    const projection = yield* projections.getThreadProjection(threadId);
    const sent = projection.messages.find(
      (message) => message.id === MessageId.make("owner-message"),
    );
    assert.equal(sent?.text, "Mine");
    assert.isUndefined(sent?.context?.guest);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replays a stored guest share and still cleans up its waiting guest files", () =>
  Effect.gen(function* () {
    yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* projections.getThread(threadId);
    const now = yield* DateTime.now;
    const shareId = GuestShareId.make("share:historical");
    const attachmentId = ChatAttachmentId.make("guest-waiting");
    yield* projections.apply({
      id: EventId.make("event:historical-guest-share"),
      type: "thread.guest-share-updated",
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        guestShare: {
          id: shareId,
          host: "env.test",
          createdAt: DateTime.formatIso(now),
          expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
          guestName: "Sam",
          messages: [
            {
              id: guestMessageId,
              text: "Why?",
              status: "pending",
              submittedAt: DateTime.formatIso(now),
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 4,
                },
              ],
            },
          ],
        },
      },
    });
    assert.equal((yield* projections.getThread(threadId)).guestShare?.id, shareId);
    assert.include(yield* projections.getThreadAttachmentIds(threadId), attachmentId);
  }).pipe(Effect.provide(layerTest)),
);
