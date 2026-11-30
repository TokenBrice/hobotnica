import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@hobotnica/shared/toolOutput";
import * as NodeSqliteClient from "@hobotnica/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { capSubagentForStorage, capTurnItemForStorage } from "../orchestration-v2/storageCaps.ts";
import { stripUnservedToolOutputImageBytes } from "../orchestration-v2/toolOutputImageBytes.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId: providerInstanceId, model: "claude-sonnet-4-6" };

function makeThread(
  id: ThreadId,
  projectId: ProjectId,
  at: DateTime.Utc,
  options?: {
    readonly parentThreadId?: ThreadId;
    readonly settledAt?: DateTime.Utc | null;
  },
): OrchestrationV2AppThread {
  const parentThreadId = options?.parentThreadId ?? null;
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: parentThreadId ?? id,
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
    },
    forkedFrom: null,
    createdBy: parentThreadId === null ? "user" : "agent",
    creationSource: "mcp",
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: options?.settledAt ?? null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function fileSizeOrZero(fs: FileSystem.FileSystem, filePath: string) {
  return fs.stat(filePath).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  );
}

it.effect(
  "bounds SQLite size under an 8-subagent wave with huge outputs, inline base64 PNGs, streaming bursts, and settled >24h compaction",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-antibloat-" });
      const dbPath = path.join(tempDir, "userdata", "statev2.sqlite");

      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "hobotnica-antibloat-cfg-",
      });
      const dbLayer = SqlitePersistence.layerFromPath(dbPath).pipe(
        Layer.provide(NodeServices.layer),
      );
      const eventStoreLayer = EventStore.layer.pipe(Layer.provideMerge(dbLayer));
      const projectionStoreLayer = ProjectionStore.layer.pipe(Layer.provideMerge(dbLayer));
      const stores = Layer.mergeAll(dbLayer, eventStoreLayer, projectionStoreLayer);
      const appLayer = Layer.mergeAll(
        stores,
        configLayer,
        OrchestrationEventStore.layer.pipe(Layer.provide(dbLayer)),
        EventSink.layer.pipe(Layer.provide(stores)),
        ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
        DatabaseStorage.layer.pipe(
          Layer.provide(ProjectionMaintenance.layer),
          Layer.provide(dbLayer),
          Layer.provide(configLayer),
          // Park background DatabaseStorage timers so TestClock.adjust does not race explicit WAL truncation.
          Layer.provide(Layer.succeed(ServerActivation, Effect.never)),
        ),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const storage = yield* DatabaseStorage.DatabaseStorage;

        const now = yield* DateTime.now;
        const settledAt = DateTime.subtract(now, { hours: 30 });
        const projectId = ProjectId.make("project:wave-stress");
        const parentId = ThreadId.make("thread:wave-parent");

        // Synthetic raw payloads totaling >12 MiB before anti-bloat protections.
        const rawPngBytes = 520 * 1024;
        const rawPngBase64 = Buffer.alloc(rawPngBytes, 0xab).toString("base64");
        const rawPngFingerprint = rawPngBase64.slice(0, 128);
        const hugeCommandOutput = (agentIndex: number) =>
          `AGENT_${agentIndex}_OLD_STDOUT\n${`build log line ${agentIndex} 🚀\n`.repeat(12_000)}AGENT_${agentIndex}_TAIL_OK\n`;
        const hugeReasoningText = (agentIndex: number) =>
          `Agent ${agentIndex} deep reasoning: ${"thought ".repeat(3_000)}`;
        const hugeSubagentPrompt = (agentIndex: number) =>
          `Delegate wave task #${agentIndex}: ${"spec ".repeat(10_000)}`;
        const preservedResultSummary = (agentIndex: number) =>
          `Wave worker #${agentIndex} summary: verified all invariants cleanly.`;
        const preservedFinalAnswer = (agentIndex: number) =>
          `Final verified answer for agent #${agentIndex}: ${"conclusion ".repeat(1_200)}`;

        let rawIngestedBytes = 0;

        yield* sink.write({
          events: [
            {
              id: EventId.make("event:wave:parent:created"),
              type: "thread.created",
              threadId: parentId,
              providerInstanceId,
              occurredAt: settledAt,
              payload: makeThread(parentId, projectId, settledAt),
            },
          ],
        });

        const agentCount = 8;
        const childIds: Array<ThreadId> = [];
        let anchoredSequence = 0;
        const anchoredPrompt = "Anchored prompt preserved through wave stress sweep.";

        for (let agentIndex = 0; agentIndex < agentCount; agentIndex += 1) {
          const childId = ThreadId.make(`thread:wave-child-${agentIndex}`);
          childIds.push(childId);
          const subagentId = NodeId.make(`subagent:wave-${agentIndex}`);
          const msgId = MessageId.make(`msg:wave-${agentIndex}`);
          const assistantItemId = TurnItemId.make(`item:wave-${agentIndex}:assistant`);

          const rawCommandItem: OrchestrationV2TurnItem = {
            id: TurnItemId.make(`item:wave-${agentIndex}:cmd`),
            threadId: childId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Run test suite",
            startedAt: settledAt,
            completedAt: settledAt,
            updatedAt: settledAt,
            type: "command_execution",
            input: `vp test run suite-${agentIndex} ${"--flag ".repeat(4_000)}`,
            output: hugeCommandOutput(agentIndex),
          };

          const htmlRender = {
            attachmentId: `att:wave-html-${agentIndex}`,
            title: `Wave ${agentIndex} Report`,
            height: 420,
          };
          const viewedImagePath = `/tmp/wave-${agentIndex}-preview.png`;
          const sentMessage = `Agent #${agentIndex} sent status card to user.`;

          const rawToolItem: OrchestrationV2TurnItem = {
            id: TurnItemId.make(`item:wave-${agentIndex}:tool`),
            threadId: childId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: "html_render",
            startedAt: settledAt,
            completedAt: settledAt,
            updatedAt: settledAt,
            type: "dynamic_tool",
            toolName: "html_render",
            viewedImagePath,
            input: { html: `<div>${"x".repeat(60_000)}</div>` },
            output: {
              structuredContent: {
                htmlRender,
                viewedImagePath,
                sentMessage,
                verboseDump: `dump-${agentIndex}-` + "D".repeat(120 * 1024),
              },
              content: [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: rawPngBase64,
                },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: rawPngBase64,
                  },
                },
              ],
            },
          };

          const rawReasoningItem: OrchestrationV2TurnItem = {
            id: TurnItemId.make(`item:wave-${agentIndex}:reasoning`),
            threadId: childId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            status: "completed",
            title: null,
            startedAt: settledAt,
            completedAt: settledAt,
            updatedAt: settledAt,
            type: "reasoning",
            text: hugeReasoningText(agentIndex),
            streaming: false,
          };

          const rawSubagent: OrchestrationV2Subagent = {
            id: subagentId,
            threadId: parentId,
            runId: null,
            parentNodeId: NodeId.make("node:wave-parent"),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: childId,
            nativeTaskRef: null,
            prompt: hugeSubagentPrompt(agentIndex),
            progress: `Progress ${agentIndex}: ${"step ".repeat(3_000)}`,
            title: `Wave Worker ${agentIndex}`,
            model: "claude-sonnet-4-6",
            status: "completed",
            result: preservedResultSummary(agentIndex),
            startedAt: settledAt,
            completedAt: settledAt,
            updatedAt: settledAt,
          };

          rawIngestedBytes +=
            Buffer.byteLength(JSON.stringify(rawCommandItem), "utf8") +
            Buffer.byteLength(JSON.stringify(rawToolItem), "utf8") +
            Buffer.byteLength(JSON.stringify(rawReasoningItem), "utf8") +
            Buffer.byteLength(JSON.stringify(rawSubagent), "utf8");

          const cappedCmd = capTurnItemForStorage(rawCommandItem);
          const cappedTool = capTurnItemForStorage(stripUnservedToolOutputImageBytes(rawToolItem));
          const cappedReasoning = capTurnItemForStorage(rawReasoningItem);
          const cappedSubagent = capSubagentForStorage(rawSubagent);

          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:wave-${agentIndex}:created`),
                type: "thread.created",
                threadId: childId,
                providerInstanceId,
                occurredAt: settledAt,
                payload: makeThread(childId, projectId, settledAt, {
                  parentThreadId: parentId,
                  settledAt,
                }),
              },
              {
                id: EventId.make(`event:wave-${agentIndex}:cmd`),
                type: "turn-item.updated",
                threadId: childId,
                occurredAt: settledAt,
                payload: cappedCmd,
              },
              {
                id: EventId.make(`event:wave-${agentIndex}:tool`),
                type: "turn-item.updated",
                threadId: childId,
                occurredAt: settledAt,
                payload: cappedTool,
              },
              {
                id: EventId.make(`event:wave-${agentIndex}:reasoning`),
                type: "turn-item.updated",
                threadId: childId,
                occurredAt: settledAt,
                payload: cappedReasoning,
              },
              {
                id: EventId.make(`event:wave-${agentIndex}:subagent`),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: settledAt,
                payload: cappedSubagent,
              },
            ],
          });

          // Emit 40 streaming assistant chunks (both message.updated & turn-item.updated).
          let accumulated = "";
          for (let chunk = 0; chunk < 40; chunk += 1) {
            accumulated += `Agent ${agentIndex} paragraph ${chunk}: streaming tokens.\n\n`;
            rawIngestedBytes += Buffer.byteLength(accumulated, "utf8") * 2;
            const written = yield* sink.write({
              events: [
                {
                  id: EventId.make(`event:wave-${agentIndex}:stream-msg:${chunk}`),
                  type: "message.updated",
                  threadId: childId,
                  occurredAt: settledAt,
                  payload: {
                    createdBy: "agent",
                    creationSource: "provider",
                    id: msgId,
                    threadId: childId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: accumulated,
                    attachments: [],
                    streaming: true,
                    createdAt: settledAt,
                    updatedAt: settledAt,
                  },
                },
                {
                  id: EventId.make(`event:wave-${agentIndex}:stream-item:${chunk}`),
                  type: "turn-item.updated",
                  threadId: childId,
                  occurredAt: settledAt,
                  payload: {
                    id: assistantItemId,
                    threadId: childId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 4,
                    status: "running",
                    title: null,
                    startedAt: settledAt,
                    completedAt: null,
                    updatedAt: settledAt,
                    type: "assistant_message",
                    messageId: msgId,
                    text: accumulated,
                    streaming: true,
                  },
                },
              ],
            });
            if (agentIndex === 0 && chunk === 5) {
              anchoredSequence = written[1]!.sequence;
            }
          }

          // Pin chunk 5 on agent 0 as a promptSequence anchor before finalizing.
          if (agentIndex === 0) {
            yield* sql`
              UPDATE orchestration_events
              SET payload_json = json_set(payload_json, '$.prompt', ${anchoredPrompt})
              WHERE sequence = ${anchoredSequence}
            `;
            const borrowerJson = JSON.stringify({
              id: NodeId.make("subagent:wave-anchor-borrower"),
              threadId: childId,
              runId: null,
              parentNodeId: NodeId.make("node:wave-anchor"),
              origin: "provider_native",
              createdBy: "agent",
              driver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "",
              promptSequence: anchoredSequence,
              title: "Anchor Borrower",
              model: null,
              status: "completed",
              result: "ok",
              startedAt: DateTime.formatIso(settledAt),
              completedAt: DateTime.formatIso(settledAt),
              updatedAt: DateTime.formatIso(settledAt),
            });
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                'event:wave-0:anchor-borrower', 'thread', ${childId},
                (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${childId}),
                'subagent.updated', ${DateTime.formatIso(settledAt)}, 'provider', ${borrowerJson}, '{}', 2
              )
            `;
          }

          // Final non-streaming assistant message & turn item sweep superseded streaming snapshots.
          const finalText = preservedFinalAnswer(agentIndex);
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:wave-${agentIndex}:final-msg`),
                type: "message.updated",
                threadId: childId,
                occurredAt: settledAt,
                payload: {
                  createdBy: "agent",
                  creationSource: "provider",
                  id: msgId,
                  threadId: childId,
                  runId: null,
                  nodeId: null,
                  role: "assistant",
                  text: finalText,
                  attachments: [],
                  streaming: false,
                  createdAt: settledAt,
                  updatedAt: settledAt,
                },
              },
              {
                id: EventId.make(`event:wave-${agentIndex}:final-item`),
                type: "turn-item.updated",
                threadId: childId,
                occurredAt: settledAt,
                payload: {
                  id: assistantItemId,
                  threadId: childId,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 4,
                  status: "completed",
                  title: null,
                  startedAt: settledAt,
                  completedAt: settledAt,
                  updatedAt: settledAt,
                  type: "assistant_message",
                  messageId: msgId,
                  text: finalText,
                  streaming: false,
                },
              },
            ],
          });
        }

        // Verify >10 MiB of synthetic raw traffic entered the pipeline.
        assert.isAbove(rawIngestedBytes, 10 * 1024 * 1024);

        // Verify superseded streaming snapshots were already swept on commit (only 1 anchored streaming row remains).
        const remainingStreamingRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events
          WHERE event_type IN ('message.updated', 'turn-item.updated')
            AND json_extract(payload_json, '$.streaming') = 1
        `;
        assert.equal(remainingStreamingRows[0]?.count, 1);

        // Verify the anchored prompt still restores cleanly.
        const anchorRead = yield* eventStore
          .read({ threadId: childIds[0]!, eventType: "subagent.updated" })
          .pipe(Stream.runCollect);
        assert.deepEqual(
          Array.from(anchorRead, (entry) =>
            entry.event.type === "subagent.updated" ? entry.event.payload.prompt : null,
          ),
          [anchoredPrompt],
        );

        // Pass 1 marks event log head and compacts >24h settled subagent projections.
        const pass1 = yield* maintenance.pruneEventStore();
        assert.equal(pass1.compactedRowCount, agentCount * 4);

        // Advance clock by 2 hours so Pass 2 prunes historical events under the 2h retention window.
        yield* TestClock.adjust("2 hours");
        const pass2 = yield* maintenance.pruneEventStore();
        assert.isAbove(pass2.deletedEventCount, 0);
        assert.equal(pass2.compactedRowCount, 0);

        // Reclaim freed pages online via DatabaseStorage incremental vacuum.
        yield* storage.reclaim;

        // Assert zero inline base64 PNG blobs survive anywhere in events or turn items.
        const base64Leaks = yield* sql<{ readonly count: number }>`
          SELECT
            (SELECT COUNT(*) FROM orchestration_events
              WHERE payload_json LIKE ${`%${rawPngFingerprint}%`})
            + (SELECT COUNT(*) FROM orchestration_v2_projection_turn_items
              WHERE payload_json LIKE ${`%${rawPngFingerprint}%`})
            AS count
        `;
        assert.equal(base64Leaks[0]?.count, 0);

        // Assert settled subagent compaction preserved htmlRender / viewedImagePath / sentMessage and final answers.
        const parentProjection = yield* projections.getThreadProjection(parentId);
        assert.lengthOf(parentProjection.subagents, agentCount);
        for (let agentIndex = 0; agentIndex < agentCount; agentIndex += 1) {
          const childId = childIds[agentIndex]!;
          const sub = parentProjection.subagents.find((s) => s.childThreadId === childId);
          assert.isDefined(sub);
          assert.isAtMost(Buffer.byteLength(sub!.prompt, "utf8"), 2 * 1024);
          assert.equal(sub!.result, preservedResultSummary(agentIndex));

          const childProjection = yield* projections.getThreadProjection(childId);
          const cmd = childProjection.turnItems.find((i) => i.type === "command_execution");
          assert.isDefined(cmd);
          if (cmd?.type === "command_execution") {
            assert.isAtMost(Buffer.byteLength(cmd.output ?? "", "utf8"), 8 * 1024);
            assert.isTrue(cmd.output?.endsWith(`AGENT_${agentIndex}_TAIL_OK\n`));
          }

          const tool = childProjection.turnItems.find((i) => i.type === "dynamic_tool");
          assert.isDefined(tool);
          if (tool?.type === "dynamic_tool") {
            assert.isAtMost(Buffer.byteLength(JSON.stringify(tool.output), "utf8"), 8 * 1024);
            assert.equal(tool.viewedImagePath, `/tmp/wave-${agentIndex}-preview.png`);
            const out = tool.output as {
              structuredContent: Record<string, unknown>;
              content: ReadonlyArray<Record<string, unknown>>;
            };
            assert.deepEqual(out.structuredContent.htmlRender, {
              attachmentId: `att:wave-html-${agentIndex}`,
              title: `Wave ${agentIndex} Report`,
              height: 420,
            });
            assert.equal(
              out.structuredContent.viewedImagePath,
              `/tmp/wave-${agentIndex}-preview.png`,
            );
            assert.equal(
              out.structuredContent.sentMessage,
              `Agent #${agentIndex} sent status card to user.`,
            );
            assert.deepEqual(htmlRenderFromToolItem(tool), {
              attachmentId: `att:wave-html-${agentIndex}`,
              title: `Wave ${agentIndex} Report`,
              height: 420,
            });
            assert.equal(
              sentMessageFromToolItem({ toolName: "send_to_user", output: tool.output }),
              `Agent #${agentIndex} sent status card to user.`,
            );
          }

          const reasoning = childProjection.turnItems.find((i) => i.type === "reasoning");
          assert.isDefined(reasoning);
          if (reasoning?.type === "reasoning") {
            assert.isAtMost(Buffer.byteLength(reasoning.text, "utf8"), 8 * 1024);
          }

          const answerItem = childProjection.turnItems.find((i) => i.type === "assistant_message");
          assert.isDefined(answerItem);
          if (answerItem?.type === "assistant_message") {
            assert.equal(answerItem.text, preservedFinalAnswer(agentIndex));
          }
          assert.equal(childProjection.messages[0]?.text, preservedFinalAnswer(agentIndex));
        }
      }).pipe(Effect.provide(appLayer));

      // Truncate the WAL after the worker pool closes so the background checkpoint worker cannot race TRUNCATE.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const checkpoint = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
        assert.equal(checkpoint[0]?.busy, 0);
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: dbPath }).pipe(Layer.provide(NodeServices.layer)),
        ),
      );

      // Verify final SQLite file + WAL stays tiny (< 2 MiB despite >12 MiB of synthetic wave traffic).
      const mainBytes = yield* fileSizeOrZero(fs, dbPath);
      const walBytes = yield* fileSizeOrZero(fs, `${dbPath}-wal`);
      const totalDiskBytes = mainBytes + walBytes;
      assert.isAbove(mainBytes, 0);
      assert.isBelow(totalDiskBytes, 2 * 1024 * 1024);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
