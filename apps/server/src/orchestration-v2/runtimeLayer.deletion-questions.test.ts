import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  ChatAttachmentId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { markHistoricalSideChat } from "./testkit/HistoricalSideChat.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreReadError } from "./projection/errors.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimeLayerTestkit from "./runtimeLayer.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  commands,
  events as testEvents,
  messageFixture,
  runFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  layerPlatformTest,
  layerServerConfig,
  modelSelection,
  layerGitTest,
  driver,
  claudeInstanceId,
  claudeDriver,
  antigravityInstanceId,
  acpInstanceId,
  layerTestProviderInstanceRegistry,
  layerTest,
} from "./runtimeLayer.testHelpers.testkit.ts";

const layerResourceCleanupTest = ResourceCleanupService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(Layer.mock(PreviewManager.PreviewManager)({ close: () => Effect.void })),
  ),
);

const layerProjectDeletionTest = Layer.mergeAll(
  RuntimeLayerTestkit.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
  RuntimeLayer.layerProjectService,
  RuntimeLayer.layerEventSink,
  ProjectionStore.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
    }),
  ),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provideMerge(layerResourceCleanupTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqliteTestkit.layerMemory),
  // Exposed so tests can reach the attachments directory that resource cleanup removes from.
  Layer.provideMerge(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitTest),
  Layer.provideMerge(layerPlatformTest),
);

const writeHtmlRenderRun = Effect.fn("test.writeHtmlRenderRun")(function* (input: {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly ordinal: number;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const runId = RunId.make(`html-fork-run:${input.key}`);
  const messageId = MessageId.make(`html-fork-message:${input.key}`);
  const attachmentId = createAttachmentId(input.threadId, "html")!;
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const pagePath = (yield* Path.Path).join(attachmentsDir, `${attachmentId}.html`);
  yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
  yield* fileSystem.writeFileString(pagePath, "<p>Page</p>");
  yield* eventSink.write({
    events: [
      testEvents.runCreated({
        id: `html-fork-run:${input.key}`,
        runId,
        occurredAt: now,
        payload: runFixture({
          id: runId,
          threadId: input.threadId,
          ordinal: input.ordinal,
          modelSelection,
          userMessageId: messageId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        }),
      }),
      testEvents.messageUpdated({
        id: `html-fork-message:${input.key}`,
        runId,
        occurredAt: now,
        payload: messageFixture({
          id: messageId,
          threadId: input.threadId,
          runId,
          text: "Publish a page",
          createdAt: now,
        }),
      }),
      testEvents.turnItemUpdated({
        id: `html-fork-item:${input.key}`,
        runId,
        occurredAt: now,
        payload: turnItemFixture({
          id: TurnItemId.make(`html-fork-item:${input.key}`),
          type: "dynamic_tool",
          threadId: input.threadId,
          runId,
          nodeId: null,
          ordinal: 0,
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          toolName: "mcp__hobotnica__html_render",
          input: {},
          output: [
            {
              type: "text",
              text: JSON.stringify({ htmlRender: { attachmentId, title: "Page", height: 300 } }),
            },
          ],
        }),
      }),
    ],
  });
  return { runId, pagePath };
});

it.layer(layerProjectDeletionTest)("project deletion during thread commands", (it) => {
  it.effect.each(["no fork", "a live fork"] as const)(
    "a queued edit's cleanup keeps a file earlier history still shows, with %s",
    (fork) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const key = `queued-edit-shared-file-${fork.replaceAll(" ", "-")}`;
        const threadId = ThreadId.make(key);
        const storedFile = (name: string) =>
          ({
            type: "image",
            id: createAttachmentId(threadId)!,
            name: `${name}.png`,
            mimeType: "image/png",
            sizeBytes: 5,
          }) as const;
        const shared = storedFile("shared");
        const dropped = storedFile("dropped");
        const filePath = (file: typeof shared) =>
          path.join(config.attachmentsDir, `${file.id}.png`);
        yield* fileSystem.writeFileString(filePath(shared), "bytes");
        yield* fileSystem.writeFileString(filePath(dropped), "bytes");
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${key}:create`),
            threadId,
            projectId: ProjectId.make("queued-edit-shared-file-project"),
            title: "Shared file",
            modelSelection,
          }),
        );
        const writeRun = Effect.fn("test.writeQueuedEditRun")(function* (input: {
          readonly name: string;
          readonly ordinal: number;
          readonly status: "completed" | "queued";
          readonly attachments: ReadonlyArray<typeof shared>;
        }) {
          const now = yield* DateTime.now;
          const runId = RunId.make(`${key}:${input.name}`);
          const messageId = MessageId.make(`${key}:${input.name}`);
          const completed = input.status === "completed";
          yield* eventSink.write({
            events: [
              testEvents.runCreated({
                id: `${key}:${input.name}:run`,
                runId,
                occurredAt: now,
                payload: runFixture({
                  id: runId,
                  threadId,
                  ordinal: input.ordinal,
                  modelSelection,
                  userMessageId: messageId,
                  status: input.status,
                  requestedAt: now,
                  startedAt: completed ? now : null,
                  completedAt: completed ? now : null,
                }),
              }),
              testEvents.messageUpdated({
                id: `${key}:${input.name}:message`,
                runId,
                occurredAt: now,
                payload: messageFixture({
                  id: messageId,
                  threadId,
                  runId,
                  text: `Send ${input.name} work`,
                  attachments: input.attachments,
                  createdAt: now,
                }),
              }),
            ],
          });
          return runId;
        });

        const sourceRunId = yield* writeRun({
          name: "source",
          ordinal: 1,
          status: "completed",
          attachments: [shared],
        });
        if (fork !== "no fork") {
          const forkThreadId = ThreadId.make(`${key}:fork`);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`${key}:fork`),
            sourceThreadId: threadId,
            targetThreadId: forkThreadId,
            sourcePoint: { type: "run", runId: sourceRunId },
            createdBy: "user",
            creationSource: "web",
          });
        }
        const queuedRunId = yield* writeRun({
          name: "queued",
          ordinal: 2,
          status: "queued",
          attachments: [shared, dropped],
        });
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`${key}:edit`),
          threadId,
          runId: queuedRunId,
          text: "Send queued work without files",
          attachments: [],
        });
        yield* worker.drain();

        assert.isFalse(yield* fileSystem.exists(filePath(dropped)));
        assert.equal(yield* fileSystem.readFileString(filePath(shared)), "bytes");

        if (fork !== "no fork") {
          const laterRunId = yield* writeRun({
            name: "later",
            ordinal: 3,
            status: "completed",
            attachments: [shared],
          });
          const laterForkId = ThreadId.make(`${key}:later-fork`);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`${key}:later-fork`),
            sourceThreadId: threadId,
            targetThreadId: laterForkId,
            sourcePoint: { type: "run", runId: laterRunId },
            createdBy: "user",
            creationSource: "web",
          });
          for (const id of [threadId, laterForkId]) {
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`${key}:delete:${id}`),
              threadId: id,
            });
            yield* worker.drain();
            assert.equal(yield* fileSystem.readFileString(filePath(shared)), "bytes");
          }
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`${key}:delete-first-fork`),
            threadId: ThreadId.make(`${key}:fork`),
          });
          yield* worker.drain();
          assert.isFalse(yield* fileSystem.exists(filePath(shared)));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for an in-flight thread update before planning deletion", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const projectId = ProjectId.make("runtime-project-delete-concurrent");
      const threadId = ThreadId.make("runtime-thread-delete-concurrent");
      const updateCommandId = CommandId.make("runtime-thread-delete-concurrent-update");
      yield* projects.create({
        commandId: CommandId.make("runtime-project-delete-concurrent-create"),
        projectId,
        title: "Concurrent deletion",
        workspaceRoot: "/work/concurrent-deletion",
      });
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-thread-delete-concurrent-create"),
          threadId,
          projectId,
          title: "Original title",
          modelSelection,
        }),
      );

      const updateReady = yield* Deferred.make<void>();
      const releaseUpdate = yield* Deferred.make<void>();
      const deletionQueued = yield* Deferred.make<void>();
      const commitCommand = eventSink.commitCommand;
      const withLock = executor.withLock;
      let threadLockRequests = 0;
      const commitSpy = vi
        .spyOn(eventSink, "commitCommand")
        .mockImplementation((input) =>
          input.commandId === updateCommandId
            ? Deferred.succeed(updateReady, undefined).pipe(
                Effect.andThen(Deferred.await(releaseUpdate)),
                Effect.andThen(commitCommand(input)),
              )
            : commitCommand(input),
        );
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => {
        if (key !== threadId || ++threadLockRequests !== 2) return withLock(key, effect);
        return Deferred.succeed(deletionQueued, undefined).pipe(
          Effect.andThen(withLock(key, effect)),
        );
      };
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      yield* Effect.gen(function* () {
        const updateFiber = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: updateCommandId,
            threadId,
            title: "Updated before deletion",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(updateReady),
          Fiber.join(updateFiber).pipe(
            Effect.andThen(Effect.die("The update completed before reaching its commit barrier.")),
          ),
        );
        const deleteFiber = yield* projects
          .delete({
            commandId: CommandId.make("runtime-project-delete-concurrent-delete"),
            projectId,
            force: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(deletionQueued),
          Fiber.join(deleteFiber).pipe(
            Effect.andThen(Effect.die("Project deletion bypassed the in-flight thread command.")),
          ),
        );
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(updateFiber);
        const deletedProject = yield* Fiber.join(deleteFiber);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNotNull(deletedProject.deletedAt);
        assert.isNotNull(projection.thread.deletedAt);
        assert.equal(projection.thread.title, "Updated before deletion");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            commitSpy.mockRestore();
            lockSpy.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect(
    "deletes a side chat with its parent only after the side chat's in-flight command",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const projectId = ProjectId.make("runtime-side-chat-delete");
        const parentId = ThreadId.make("runtime-side-chat-delete-parent");
        const sideChatId = ThreadId.make("runtime-side-chat-delete-child");
        const updateCommandId = CommandId.make("runtime-side-chat-delete-update");
        yield* projects.create({
          commandId: CommandId.make("runtime-side-chat-delete-project"),
          projectId,
          title: "Side chat deletion",
          workspaceRoot: "/work/side-chat-deletion",
        });
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("runtime-side-chat-delete-create"),
            threadId: parentId,
            projectId,
            title: "Parent",
            modelSelection,
          }),
        );
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("runtime-side-chat-delete-side-chat"),
            threadId: sideChatId,
            projectId,
            title: "Side chat",
            modelSelection,
          }),
        );
        yield* markHistoricalSideChat(sideChatId, parentId);

        const updateReady = yield* Deferred.make<void>();
        const releaseUpdate = yield* Deferred.make<void>();
        const deletionQueued = yield* Deferred.make<void>();
        const commitCommand = eventSink.commitCommand;
        const withLock = executor.withLock;
        let sideChatLockRequests = 0;
        const commitSpy = vi
          .spyOn(eventSink, "commitCommand")
          .mockImplementation((input) =>
            input.commandId === updateCommandId
              ? Deferred.succeed(updateReady, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseUpdate)),
                  Effect.andThen(commitCommand(input)),
                )
              : commitCommand(input),
          );
        const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
          key,
          effect,
        ) => {
          if (key !== sideChatId || ++sideChatLockRequests !== 2) return withLock(key, effect);
          return Deferred.succeed(deletionQueued, undefined).pipe(
            Effect.andThen(withLock(key, effect)),
          );
        };
        const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
        yield* Effect.gen(function* () {
          const updateFiber = yield* orchestrator
            .dispatch({
              type: "thread.metadata.update",
              commandId: updateCommandId,
              threadId: sideChatId,
              title: "Updated before deletion",
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.raceFirst(
            Deferred.await(updateReady),
            Fiber.join(updateFiber).pipe(
              Effect.andThen(
                Effect.die("The update completed before reaching its commit barrier."),
              ),
            ),
          );
          const deleteFiber = yield* orchestrator
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make("runtime-side-chat-delete-parent"),
              threadId: parentId,
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.raceFirst(
            Deferred.await(deletionQueued),
            Fiber.join(deleteFiber).pipe(
              Effect.andThen(Effect.die("Parent deletion bypassed the side chat's command.")),
            ),
          );
          yield* Deferred.succeed(releaseUpdate, undefined);
          yield* Fiber.join(updateFiber);
          yield* Fiber.join(deleteFiber);
          const sideChat = yield* orchestrator.getThreadProjection(sideChatId);
          assert.isNotNull(sideChat.thread.deletedAt);
          assert.equal(sideChat.thread.title, "Updated before deletion");
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              commitSpy.mockRestore();
              lockSpy.mockRestore();
            }),
          ),
        );
      }),
  );

  // A fork from a side chat onto its parent used to lock the side chat, then the parent: the
  // reverse of the parent delete's order.
  it.effect("a parent delete and a fork from its side chat onto the parent do not deadlock", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const projectId = ProjectId.make("runtime-side-chat-lock-order");
      const parentId = ThreadId.make("runtime-side-chat-lock-order-parent");
      const sideChatId = ThreadId.make("runtime-side-chat-lock-order-child");
      yield* projects.create({
        commandId: CommandId.make("runtime-side-chat-lock-order-project"),
        projectId,
        title: "Side chat lock order",
        workspaceRoot: "/work/side-chat-lock-order",
      });
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-side-chat-lock-order-create"),
          threadId: parentId,
          projectId,
          title: "Parent",
          modelSelection,
        }),
      );
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-side-chat-lock-order-side-chat"),
          threadId: sideChatId,
          projectId,
          title: "Side chat",
          modelSelection,
        }),
      );
      yield* markHistoricalSideChat(sideChatId, parentId);

      const deleteHoldsParent = yield* Deferred.make<void>();
      const releaseDelete = yield* Deferred.make<void>();
      const forkWaitsForParent = yield* Deferred.make<void>();
      const withLock = executor.withLock;
      let parentLockRequests = 0;
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => {
        if (key !== parentId) return withLock(key, effect);
        // Dispatch builds locks it may not run, so count when one runs.
        return Effect.suspend(() =>
          ++parentLockRequests === 1
            ? withLock(
                key,
                Deferred.succeed(deleteHoldsParent, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseDelete)),
                  Effect.andThen(effect),
                ),
              )
            : Deferred.succeed(forkWaitsForParent, undefined).pipe(
                Effect.andThen(withLock(key, effect)),
              ),
        );
      };
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      yield* Effect.gen(function* () {
        const deleteFiber = yield* orchestrator
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make("runtime-side-chat-lock-order-delete"),
            threadId: parentId,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(deleteHoldsParent);
        const forkFiber = yield* orchestrator
          .dispatch({
            type: "thread.fork",
            commandId: CommandId.make("runtime-side-chat-lock-order-fork-back"),
            sourceThreadId: sideChatId,
            targetThreadId: parentId,
            sourcePoint: { type: "latest_stable" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(forkWaitsForParent);
        yield* Deferred.succeed(releaseDelete, undefined);
        yield* Fiber.join(deleteFiber);
        yield* Fiber.join(forkFiber);
        assert.isNotNull((yield* orchestrator.getThreadProjection(parentId)).thread.deletedAt);
        assert.isNotNull((yield* orchestrator.getThreadProjection(sideChatId)).thread.deletedAt);
      }).pipe(Effect.ensuring(Effect.sync(() => lockSpy.mockRestore())));
    }),
  );

  it.effect("deleted sources keep the html_render pages any live fork shows", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("html-fork-project");
      const sourceThreadId = ThreadId.make("html-fork-source");
      const forkThreadId = ThreadId.make("html-fork-target");
      yield* projects.create({
        commandId: CommandId.make("html-fork-project"),
        projectId,
        title: "Page family",
        workspaceRoot: "/work/html-fork",
      });
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("html-fork-create"),
          threadId: sourceThreadId,
          projectId,
          title: "Page source",
          modelSelection,
        }),
      );
      const inherited = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "inherited",
        ordinal: 1,
      });
      const fork = (sourceThreadId: ThreadId, runId: RunId, targetThreadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make(`html-fork:${targetThreadId}`),
          sourceThreadId,
          targetThreadId,
          sourcePoint: { type: "run", runId },
          createdBy: "user",
          creationSource: "web",
        });
      yield* fork(sourceThreadId, inherited.runId, forkThreadId);
      const forkPage = yield* writeHtmlRenderRun({
        threadId: forkThreadId,
        key: "fork",
        ordinal: 1,
      });
      const [first, second] = [ThreadId.make("html-fork-first"), ThreadId.make("html-fork-second")];
      yield* fork(forkThreadId, forkPage.runId, first);
      // Project deletion goes newest first, so it reaches `second` before `first`.
      yield* TestClock.adjust("1 second");
      yield* fork(forkThreadId, forkPage.runId, second);
      const firstRun = yield* writeHtmlRenderRun({ threadId: first, key: "first", ordinal: 1 });
      const later = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "later",
        ordinal: 2,
      });
      const deleteThread = (threadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`html-fork-delete:${threadId}`),
          threadId,
        });
      const pagesOnDisk = Effect.gen(function* () {
        yield* worker.drain();
        return yield* Effect.forEach([inherited, forkPage, later], (page) =>
          fileSystem.exists(page.pagePath),
        );
      });
      yield* deleteThread(forkThreadId);
      yield* deleteThread(sourceThreadId);
      assert.deepEqual(yield* pagesOnDisk, [true, true, false]);

      // `first`'s delete pauses after reading what to free. A fork of it and the project delete,
      // which reaches `second`, must each wait on a lock it holds rather than decide on the same
      // state; `blocked` hears each request for one.
      const firstPlanned = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const blocked = yield* Queue.unbounded<void>();
      const readAttachmentIds = projections.getThreadAttachmentIds;
      const attachmentSpy = vi
        .spyOn(projections, "getThreadAttachmentIds")
        .mockImplementation((threadId) =>
          threadId === first
            ? readAttachmentIds(threadId).pipe(
                Effect.tap(() => Deferred.succeed(firstPlanned, undefined)),
                Effect.tap(() => Deferred.await(releaseFirst)),
              )
            : readAttachmentIds(threadId),
        );
      const deletionHeld = yield* Ref.make(false);
      const requestsHeld = (held: Effect.Effect<boolean>) =>
        Effect.all([Deferred.isDone(firstPlanned), held]).pipe(
          Effect.flatMap(([planned, isHeld]) =>
            planned && isHeld ? Queue.offer(blocked, undefined) : Effect.void,
          ),
        );
      const { withLock, withDeletionLock } = executor;
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => requestsHeld(Effect.succeed(key === first)).pipe(Effect.andThen(withLock(key, effect)));
      const observeDeletion: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withDeletionLock"] =
        (effect) =>
          requestsHeld(Ref.get(deletionHeld)).pipe(
            Effect.andThen(
              withDeletionLock(
                Ref.set(deletionHeld, true).pipe(
                  Effect.andThen(effect),
                  Effect.ensuring(Ref.set(deletionHeld, false)),
                ),
              ),
            ),
          );
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      const deletionSpy = vi
        .spyOn(executor, "withDeletionLock")
        .mockImplementation(observeDeletion);
      const forkOfDeleted = yield* Effect.gen(function* () {
        const firstFiber = yield* deleteThread(first).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(firstPlanned);
        const forkFiber = yield* fork(first, firstRun.runId, ThreadId.make("html-fork-late")).pipe(
          Effect.match({
            onSuccess: () => "created",
            onFailure: (error) => ("cause" in error ? String(error.cause) : error._tag),
          }),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(forkFiber));
        const projectFiber = yield* projects
          .delete({ commandId: CommandId.make("html-fork-project-delete"), projectId, force: true })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(projectFiber));
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(firstFiber);
        yield* Fiber.join(projectFiber);
        return yield* Fiber.join(forkFiber);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lockSpy.mockRestore();
            deletionSpy.mockRestore();
            attachmentSpy.mockRestore();
          }),
        ),
      );
      assert.deepEqual(
        { afterLastForks: yield* pagesOnDisk, forkOfDeleted },
        { afterLastForks: [false, false, false], forkOfDeleted: `Thread ${first} was deleted.` },
      );
    }),
  );
});

it.effect.each(["completed", "unclaimed", "ended", "running", "retry", "succeeded"] as const)(
  "resolves active steer delivery (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("runtime-delivery-intent");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-delivery-intent-create"),
          threadId,
          projectId: ProjectId.make("runtime-delivery-intent-project"),
          title: "Delivery intent",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("runtime-delivery-intent-first"),
          threadId,
          messageId: MessageId.make("runtime-delivery-intent-first"),
          text: "Start work.",
        }),
      );
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerThread = initial.providerThreads[0]!;
      const now = yield* DateTime.now;
      const providerSession = {
        id: providerThread.providerSessionId!,
        driver,
        providerInstanceId: modelSelection.instanceId,
        status: "running" as const,
        cwd: process.cwd(),
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const providerTurn = {
        id: ProviderTurnId.make("runtime-delivery-intent-turn"),
        providerThreadId: providerThread.id,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      yield* eventSink.write({
        commandId: CommandId.make("runtime-delivery-intent-running"),
        events: [
          testEvents.runUpdated({
            id: "runtime-delivery-intent-run-event",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          }),
          {
            id: EventId.make("runtime-delivery-intent-session-event"),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: providerSession,
          },
          testEvents.providerTurnUpdated({
            id: "runtime-delivery-intent-turn-event",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: providerTurn,
          }),
        ],
      });
      const sessionSpy = vi.spyOn(sessions, "get").mockReturnValue(
        Effect.succeedSome({
          providerSession,
        } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));

      const steerCommandId = CommandId.make("runtime-delivery-intent-auto");
      const steerMessageId = MessageId.make("runtime-delivery-intent-auto");
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: steerCommandId,
          threadId,
          messageId: steerMessageId,
          text: "Include this in the active work.",
          deliveryIntent: "auto",
        }),
      );
      const steered = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(steered.runs, 1);
      assert.equal(
        steered.messages.find((message) => message.id === steerMessageId)?.runId,
        run.id,
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(steerCommandId)).map((effect) => effect.request),
        [
          {
            type: "provider-turn.steer",
            providerSessionId: providerSession.id,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            messageId: steerMessageId,
            modelSelection: run.modelSelection,
            steerFollowUpAfterRunOrdinal: run.ordinal,
          },
        ],
      );

      const complete = eventSink.write({
        commandId: CommandId.make("runtime-delivery-intent-completed"),
        events: [
          testEvents.runUpdated({
            id: "runtime-delivery-intent-run-completed",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          }),
          testEvents.providerTurnUpdated({
            id: "runtime-delivery-intent-turn-completed",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...providerTurn, status: "completed", completedAt: now },
          }),
        ],
      });

      if (outcome !== "completed") {
        const claim = outbox
          .claimNext({ workerId: threadId, maxRunningTitleGenerations: 0 })
          .pipe(Effect.map(Option.getOrThrow));
        const start = yield* claim;
        assert.equal(start.request.type, "provider-turn.start");
        yield* outbox.succeed({ effectId: start.id, workerId: threadId });
        const unclaimed = outcome === "unclaimed" || outcome === "ended";
        const laterMessageId = MessageId.make("runtime-delivery-intent-later");
        if (outcome === "unclaimed") {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make("runtime-delivery-intent-later"),
              threadId,
              messageId: laterMessageId,
              text: "After the steer",
              dispatchMode: { type: "queue_after_active" },
            }),
          );
        }
        if (outcome === "ended") yield* complete;
        if (!unclaimed) {
          const steer = yield* claim;
          assert.equal(steer.request.type, "provider-turn.steer");
          const lease = { effectId: steer.id, workerId: threadId };
          if (outcome === "retry")
            yield* outbox.retry({ ...lease, error: "lost connection", delayMs: 1 });
          if (outcome === "succeeded") yield* outbox.succeed(lease);
        }
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        const queued = recovered.runs.filter(
          (candidate) => candidate.userMessageId === steerMessageId,
        );
        assert.lengthOf(queued, unclaimed ? 1 : 0);
        if (unclaimed) {
          assert.deepInclude(queued[0], { status: "queued", queueHeld: true, queuePosition: 1 });
          if (outcome === "unclaimed") {
            assert.deepInclude(
              recovered.runs.find((candidate) => candidate.userMessageId === laterMessageId),
              { status: "queued", queueHeld: true, queuePosition: 2 },
            );
          }
          assert.equal(
            recovered.messages.find((message) => message.id === steerMessageId)?.runId,
            queued[0]!.id,
          );
        }
        const uncertain = outcome === "running" || outcome === "retry";
        assert.equal(
          recovered.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === steerMessageId,
          )?.status,
          unclaimed ? "pending" : uncertain ? "cancelled" : "completed",
        );
        assert.lengthOf(
          recovered.turnItems.filter(
            (item) =>
              item.type === "system_notice" &&
              item.message?.includes("Include this in the active work."),
          ),
          uncertain ? 1 : 0,
        );
        assert.isTrue((yield* (yield* ProjectionReplay.ProjectionReplay).rebuild).valid);
        return;
      }

      yield* complete;
      const nextCommandId = CommandId.make("runtime-delivery-intent-next");
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: nextCommandId,
          threadId,
          messageId: MessageId.make("runtime-delivery-intent-next"),
          text: "The previous run finished before this arrived.",
          deliveryIntent: "restart",
        }),
      );
      const restarted = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        restarted.runs.map((candidate) => candidate.status),
        ["completed", "starting"],
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(nextCommandId)).map((effect) => effect.request.type),
        ["provider-turn.start"],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("OrchestrationV2LayerLive", (it) => {
  // regression: #37412 one thread's busy lock held up every other thread's run-end reaction
  it.effect("starts an idle thread's queued run while another thread's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const now = yield* DateTime.now;
      const startRun = Effect.fnUntraced(function* (threadId: ThreadId) {
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: ProjectId.make("runtime-run-end-isolation-project"),
            title: threadId,
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${threadId}:first`),
            threadId,
            messageId: MessageId.make(`${threadId}:first`),
            text: "Start work.",
          }),
        );
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`${threadId}:running`),
          events: [
            testEvents.runUpdated({
              id: `${threadId}:running-event`,
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            }),
          ],
        });
        return run;
      });
      const endRun = (run: OrchestrationV2Run) =>
        eventSink.write({
          commandId: CommandId.make(`${run.threadId}:completed`),
          events: [
            testEvents.runUpdated({
              id: `${run.threadId}:completed-event`,
              threadId: run.threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            }),
          ],
        });
      const busyThreadId = ThreadId.make("runtime-run-end-isolation-busy");
      const idleThreadId = ThreadId.make("runtime-run-end-isolation-idle");
      const busyRun = yield* startRun(busyThreadId);
      const idleRun = yield* startRun(idleThreadId);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`${idleThreadId}:queue`),
          threadId: idleThreadId,
          messageId: MessageId.make(`${idleThreadId}:queued`),
          text: "Run this after the current turn.",
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      const queuedRun = (yield* orchestrator.getThreadProjection(idleThreadId)).runs.find(
        (run) => run.status === "queued",
      );
      assert.isDefined(queuedRun);

      const order: string[] = [];
      const queuedRunStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queuedRun.id &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle thread's queued run started"))),
        Effect.forkScoped,
      );
      // Stands in for a long send or delegated bookkeeping holding the busy thread's lock.
      const lockHeld = yield* Deferred.make<void>();
      const busyLock = yield* executor
        .withLock(
          busyThreadId,
          Deferred.succeed(lockHeld, undefined).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.andThen(Effect.sync(() => order.push("busy thread's lock released"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(lockHeld);

      yield* endRun(busyRun);
      yield* endRun(idleRun);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);
      yield* Fiber.join(queuedRunStarted);

      assert.deepEqual(order, ["idle thread's queued run started", "busy thread's lock released"]);
    }),
  );

  // regression: one coordinator's busy lock held up every other coordinator's question wake
  it.effect("wakes an idle coordinator for its task's question while another's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const now = yield* DateTime.now;
      const delegate = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${parentThreadId}:create`),
            threadId: parentThreadId,
            projectId: ProjectId.make("runtime-question-wake-project"),
            title: parentThreadId,
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`${parentThreadId}:first`),
            threadId: parentThreadId,
            messageId: MessageId.make(`${parentThreadId}:first`),
            text: "Delegate the research.",
          }),
        );
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Research the sources.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "settled_only",
        });
        const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId))
          .subagents[0]!.childThreadId!;
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const requestId = RuntimeRequestId.make(`${childThreadId}:question`);
        return {
          wakeMessageId: MessageId.make(
            `message:delegated-task-question:${parentThreadId}:${requestId}`,
          ),
          ask: eventSink.write({
            events: [
              testEvents.runtimeRequestUpdated({
                id: `${childThreadId}:question-event`,
                threadId: childThreadId,
                runId: childRun.id,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: childRun.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              }),
              testEvents.turnItemUpdated({
                id: `${childThreadId}:question-item-event`,
                runId: childRun.id,
                occurredAt: now,
                payload: turnItemFixture({
                  id: TurnItemId.make(`${childThreadId}:question-item`),
                  type: "user_input_request",
                  threadId: childThreadId,
                  runId: childRun.id,
                  nodeId: childRun.rootNodeId!,
                  ordinal: 1,
                  status: "waiting",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  requestId,
                  questions: [
                    {
                      id: "color",
                      header: "Color",
                      question: "Which color?",
                      options: [{ label: "Blue", description: "Use the existing palette." }],
                    },
                    ...Array.from({ length: 12 }, (_, index) => ({
                      id: `extra-${index}`,
                      header: "Extra",
                      question: "🎉".repeat(800),
                      options: [],
                    })),
                  ],
                }),
              }),
            ],
          }),
        };
      });
      // Started as server.ts starts it, so its wakes come from its own event stream.
      yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
        Effect.flatMap((reactor) => reactor.start()),
        Effect.provide(DelegatedTaskQuestionReactor.layer),
      );
      const busyThreadId = ThreadId.make("runtime-question-wake-busy");
      const busy = yield* delegate(busyThreadId);
      const idle = yield* delegate(ThreadId.make("runtime-question-wake-idle"));

      const order: string[] = [];
      const idleWoken = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "message.updated" && event.payload.id === idle.wakeMessageId,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle coordinator woken"))),
        Effect.forkScoped,
      );
      // Stands in for a long send or delegated bookkeeping holding the busy coordinator's lock.
      const lockHeld = yield* Deferred.make<void>();
      const busyLock = yield* executor
        .withLock(
          busyThreadId,
          Deferred.succeed(lockHeld, undefined).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.andThen(Effect.sync(() => order.push("busy coordinator's lock released"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(lockHeld);

      yield* busy.ask;
      yield* idle.ask;
      // The wake reads the workspace from disk; behind the busy lock it would never arrive here.
      yield* Fiber.join(idleWoken);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);

      assert.deepEqual(order, ["idle coordinator woken", "busy coordinator's lock released"]);
      const idleParent = yield* orchestrator.getThreadProjection(
        ThreadId.make("runtime-question-wake-idle"),
      );
      const text = idleParent.messages.find((message) => message.id === idle.wakeMessageId)!.text;
      const inline = text.slice(
        text.indexOf('{"questions":'),
        text.indexOf(" Read the full request"),
      );
      assert.include(inline, '"prompt":"Which color?"');
      assert.include(inline, '"label":"Blue"');
      assert.isAtMost(new TextEncoder().encode(inline).byteLength, 4096);
    }),
  );

  const seedPendingQuestion = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId | null,
    responseCapability: OrchestrationV2RuntimeRequest["responseCapability"],
    attachmentsAllowed?: boolean,
  ) {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const requestId = RuntimeRequestId.make(`${threadId}:request`);
    const nodeId = NodeId.make(`${threadId}:node`);
    const itemId = TurnItemId.make(`${threadId}:item`);
    yield* eventSink.write({
      commandId: CommandId.make(`${threadId}:seed`),
      events: [
        testEvents.nodeUpdated({
          id: `${threadId}:node-event`,
          nodeId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        }),
        testEvents.runtimeRequestUpdated({
          id: `${threadId}:request-event`,
          threadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability,
            createdAt: now,
            resolvedAt: null,
          },
        }),
        testEvents.turnItemUpdated({
          id: `${threadId}:item-event`,
          nodeId,
          occurredAt: now,
          payload: turnItemFixture({
            id: itemId,
            type: "user_input_request",
            threadId,
            runId,
            nodeId,
            ordinal: 0,
            status: "waiting",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            requestId,
            questions: [
              {
                id: "color",
                header: "Color",
                question: "Which color?",
                options: [],
                attachmentsAllowed: attachmentsAllowed ?? false,
                attachmentsAllowedInMessage: true,
              },
              {
                id: "sizes",
                header: "Sizes",
                question: "Which sizes?",
                options: [],
                multiSelect: true,
                attachmentsAllowed: false,
              },
              {
                id: "note",
                header: "Note",
                question: "Anything else?",
                options: [],
                required: false,
                attachmentsAllowedInMessage: true,
              },
            ],
          }),
        }),
      ],
    });
    return { requestId, nodeId, itemId };
  });

  it.effect.each([
    { trigger: "startup", scope: "run" },
    { trigger: "shutdown", scope: "session" },
  ] as const)(
    "recovers only reconstructable user questions and keeps their cards pending on $trigger ($scope)",
    ({ trigger, scope }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`runtime-recovered-question-${trigger}-${scope}`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`runtime-recovered-question-create-${trigger}-${scope}`),
            threadId,
            projectId: ProjectId.make(`runtime-recovered-question-project-${trigger}-${scope}`),
            title: "Async question",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        if (scope === "run") {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`${threadId}:run`),
              threadId,
              messageId: MessageId.make(`${threadId}:message`),
              text: "Ask me a question",
            }),
          );
        }
        const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.id ?? null;
        const { requestId, nodeId, itemId } = yield* seedPendingQuestion(threadId, runId, {
          type: "live",
          providerSessionId: ProviderSessionId.make(`lost-session-${trigger}-${scope}`),
        });
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const original = yield* orchestrator.getThreadProjection(threadId);
        const request = original.runtimeRequests[0]!;
        const questionItem = original.turnItems.find((item) => item.type === "user_input_request")!;
        const nativeThreadId = ThreadId.make(`runtime-recovered-native-child-${trigger}-${scope}`);
        const nativeRequestId = RuntimeRequestId.make(
          `runtime-recovered-native-request-${trigger}-${scope}`,
        );
        const approvalId = RuntimeRequestId.make(`runtime-recovered-approval-${trigger}-${scope}`);
        const missingTextId = RuntimeRequestId.make(
          `runtime-recovered-missing-text-${trigger}-${scope}`,
        );
        yield* eventSink.write({
          events: [
            testEvents.runtimeRequestUpdated({
              id: `recovery-approval-${trigger}-${scope}`,
              threadId,
              occurredAt: now,
              payload: { ...request, id: approvalId, kind: "command" },
            }),
            testEvents.runtimeRequestUpdated({
              id: `recovery-missing-text-${trigger}-${scope}`,
              threadId,
              occurredAt: now,
              payload: { ...request, id: missingTextId },
            }),
            testEvents.threadCreated({
              id: `recovery-native-thread-${trigger}-${scope}`,
              threadId: nativeThreadId,
              occurredAt: now,
              payload: {
                ...original.thread,
                id: nativeThreadId,
                creationSource: "provider",
                lineage: {
                  parentThreadId: threadId,
                  rootThreadId: threadId,
                  relationshipToParent: "subagent",
                },
              },
            }),
            testEvents.runtimeRequestUpdated({
              id: `recovery-native-request-${trigger}-${scope}`,
              threadId: nativeThreadId,
              occurredAt: now,
              payload: { ...request, id: nativeRequestId },
            }),
            testEvents.turnItemUpdated({
              id: `recovery-native-item-${trigger}-${scope}`,
              threadId: nativeThreadId,
              occurredAt: now,
              payload: {
                ...questionItem,
                id: TurnItemId.make(`recovery-native-item-${trigger}-${scope}`),
                type: "user_input_request",
                threadId: nativeThreadId,
                runId: null,
                requestId: nativeRequestId,
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              },
            }),
          ],
        });
        yield* recovery.reconcile(trigger);
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        if (scope === "run") {
          assert.equal(recovered.runs[0]?.status, "cancelled");
        } else {
          assert.isEmpty(recovered.runs);
        }
        assert.deepEqual(
          recovered.runtimeRequests.find((row) => row.id === requestId),
          {
            ...request,
            responseCapability: { type: "message" },
          },
        );
        assert.equal(recovered.nodes.find((row) => row.id === nodeId)?.status, "waiting");
        assert.equal(recovered.turnItems.find((row) => row.id === itemId)?.status, "waiting");
        for (const id of [approvalId, missingTextId]) {
          const closed = recovered.runtimeRequests.find((row) => row.id === id);
          assert.equal(closed?.status, trigger === "startup" ? "expired" : "cancelled");
          assert.equal(closed?.responseCapability.type, "not_resumable");
        }
        const native = yield* orchestrator.getThreadProjection(nativeThreadId);
        assert.equal(
          native.runtimeRequests[0]?.status,
          trigger === "startup" ? "expired" : "cancelled",
        );
        assert.equal(native.runtimeRequests[0]?.responseCapability.type, "not_resumable");
        yield* recovery.reconcile("shutdown");
        yield* recovery.reconcile("startup");
        const rerecovered = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(rerecovered.runtimeRequests, recovered.runtimeRequests);
        const runItems = rerecovered.turnItems.filter((item) => item.runId === runId);
        const notices = runItems.filter((item) => item.type === "system_notice");
        assert.lengthOf(notices, scope === "run" ? 1 : 0);
        if (scope === "run") {
          assert.equal(notices[0]?.title, "Server restarted");
          assert.equal(notices[0]?.nodeId, recovered.runs[0]?.rootNodeId);
          assert.equal(notices[0]?.ordinal, Math.max(...runItems.map((item) => item.ordinal)));
        }
        const item = rerecovered.turnItems.find((row) => row.id === itemId);
        assert.equal(item?.type, "user_input_request");
        if (item?.type !== "user_input_request") return;
        assert.equal(item.responseMode, "message");
        assert.deepEqual(item.questions, questionItem.questions);

        const fs = yield* FileSystem.FileSystem;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const image = {
          type: "image" as const,
          id: ChatAttachmentId.make(createPendingAttachmentId()),
          name: "recovery.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        yield* fs.writeFile(
          resolveAttachmentPath({ attachmentsDir, attachment: image })!,
          new Uint8Array([1, 2, 3]),
        );
        const respond = {
          type: "runtime-request.respond",
          commandId: CommandId.make(`recovery-answer-${trigger}-${scope}`),
          threadId,
          requestId,
          answers: { color: "Blue", sizes: ["Small", "Large"] },
        } as const;
        const rejected = yield* ThreadMessageIntake.dispatchCommand(
          { ...respond, attachmentsByQuestionId: { sizes: [image] } },
          { managesProviders: true },
        ).pipe(Effect.flip);
        assert.equal(rejected._tag, "OrchestratorCommandRejectedError");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests.find(
            (row) => row.id === requestId,
          )?.status,
          "pending",
        );
        yield* ThreadMessageIntake.dispatchCommand(
          { ...respond, attachmentsByQuestionId: { color: [image] } },
          { managesProviders: true },
        );
        const answered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          answered.runtimeRequests.find((row) => row.id === requestId)?.status,
          "resolved",
        );
        assert.equal(answered.nodes.find((row) => row.id === nodeId)?.status, "completed");
        assert.equal(answered.turnItems.find((row) => row.id === itemId)?.status, "completed");
        assert.lengthOf(answered.runs, recovered.runs.length + 1);
        assert.equal(answered.messages.at(-1)?.attachments[0]?.name, image.name);
        assert.equal(answered.messages.at(-1)?.runId, answered.runs.at(-1)?.id);
        assert.equal(
          answered.messages.at(-1)?.text,
          "Which color?\nBlue\n\nWhich sizes?\nSmall, Large",
        );
        assert.deepEqual(
          (yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
            CommandId.make(`recovery-answer-${trigger}-${scope}`),
          )).map((effect) => effect.request.type),
          ["provider-turn.start"],
        );
      }),
  );

  it.effect("answers an async question after its provider exits and commits the answer once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-async-question");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-async-question-create"),
          threadId,
          projectId: ProjectId.make("runtime-async-question-project"),
          title: "Async question",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      const { requestId, nodeId, itemId } = yield* seedPendingQuestion(threadId, null, {
        type: "message",
      });
      const outbox = yield* EffectOutbox.EffectOutboxV2;

      const beforeInvalid = yield* orchestrator.getThreadProjection(threadId);
      const beforeSequence = yield* eventSink.latestSequence();
      for (const [index, answers] of [
        { color: " ", sizes: ["Small"] },
        { color: "Blue", sizes: ["Small", " "] },
        { color: "Blue", sizes: ["Small"], extra: " " },
      ].entries()) {
        const commandId = CommandId.make(`runtime-async-question-invalid:${index}`);
        const invalid = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId,
            threadId,
            requestId,
            answers,
          })
          .pipe(Effect.result);
        assert.equal(invalid._tag, "Failure", JSON.stringify(answers));
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), beforeInvalid);
        assert.equal(yield* eventSink.latestSequence(), beforeSequence);
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      }

      const command = {
        type: "runtime-request.respond" as const,
        commandId: CommandId.make("runtime-async-question-answer"),
        threadId,
        requestId,
        answers: { color: "  Blue  ", sizes: [], note: "" },
      };
      const accepted = yield* orchestrator.dispatch(command);
      const repeated = yield* orchestrator.dispatch(command);
      assert.equal(repeated.sequence, accepted.sequence);
      const answered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(answered.runtimeRequests[0]?.status, "resolved");
      assert.deepEqual(answered.runtimeRequests[0]?.answers, command.answers);
      assert.equal(answered.nodes.find((node) => node.id === nodeId)?.status, "completed");
      assert.equal(answered.turnItems.find((item) => item.id === itemId)?.status, "completed");
      const answeredItem = answered.turnItems.find((item) => item.id === itemId);
      assert.equal(answeredItem?.type, "user_input_request");
      if (answeredItem?.type === "user_input_request") {
        assert.deepEqual(answeredItem.questionAnswer, {
          requestId,
          answers: command.answers,
          attachmentsByQuestionId: {},
          questionTextById: {
            color: "Which color?",
            sizes: "Which sizes?",
            note: "Anything else?",
          },
        });
      }
      assert.equal(answered.messages.length, 1);
      assert.equal(answered.messages[0]?.text, "Which color?\nBlue\n\nWhich sizes?\nNone selected");
      assert.equal(answered.messages[0]?.role, "user");
      assert.equal(answered.runs.length, 1);
      assert.deepEqual(
        (yield* outbox.listByCommandId(command.commandId)).map((effect) => effect.request.type),
        ["provider-turn.start"],
      );

      const duplicate = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make("runtime-async-question-duplicate"),
        })
        .pipe(Effect.result);
      assert.equal(duplicate._tag, "Failure");
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).messages.length, 1);
    }),
  );

  it.effect.each(["runtime-request.respond", "queued-run.edit"] as const)(
    "releases %s claims after a pre-commit read fails and retries the same ID",
    (type) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const fs = yield* FileSystem.FileSystem;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const threadId = ThreadId.make(type === "queued-run.edit" ? "retry-edit" : "retry-answer");
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId: ProjectId.make("retry-attachments"),
            title: "Retry attachments",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        const image = {
          type: "image",
          id: ChatAttachmentId.make(createPendingAttachmentId()),
          name: "file.png",
          mimeType: "image/png",
          sizeBytes: 3,
        } as const;
        const staged = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
        yield* fs.writeFile(staged, new Uint8Array([1, 2, 3]));
        const commandId = CommandId.make(`${threadId}-retry`);
        const command = yield* Effect.gen(function* () {
          if (type === "runtime-request.respond") {
            const { requestId } = yield* seedPendingQuestion(threadId, null, { type: "message" });
            return {
              type,
              threadId,
              commandId,
              requestId,
              answers: { color: "Blue", sizes: ["Small"] },
              attachmentsByQuestionId: { color: [image] },
            } as const;
          }
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make("retry-active"),
              threadId,
              messageId: MessageId.make("retry-active"),
              text: "Active",
            }),
          );
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make("retry-queue"),
              threadId,
              messageId: MessageId.make("retry-queue"),
              text: "Queued",
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          const runId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.status === "queued",
          )!.id;
          return {
            type,
            threadId,
            commandId,
            runId,
            text: "Edited",
            attachments: [image],
          } as const;
        });
        const send = ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
        const claims = fs
          .readDirectory(attachmentsDir)
          .pipe(Effect.map((names) => names.filter((name) => name.startsWith(threadId))));
        if (type === "runtime-request.respond") {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          // The parent-lock lookup succeeds. Fail the message-mode answer during planning.
          const getThread = projections.getThread;
          using _read = vi
            .spyOn(projections, "getThread")
            .mockImplementationOnce(getThread)
            .mockReturnValueOnce(Effect.fail(new ProjectionStoreReadError({ threadId })));
          assert.equal((yield* send.pipe(Effect.flip))._tag, "OrchestratorCommandRejectedError");
        } else {
          // Intake checks the receipt before copying. Fail the read under the dispatch lock.
          using _read = vi
            .spyOn(receipts, "getByCommandId")
            .mockReturnValueOnce(Effect.succeedNone)
            .mockReturnValueOnce(
              Effect.fail(new CommandReceiptStore.CommandReceiptStoreReadError({ commandId })),
            );
          assert.equal((yield* send.pipe(Effect.flip))._tag, "OrchestratorCommandRejectedError");
        }
        assert.isEmpty(yield* claims);
        assert.isTrue(yield* fs.exists(staged));
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
        yield* send;
        assert.lengthOf(yield* claims, 1);
      }),
  );

  it.effect.each([
    modelSelection.instanceId,
    claudeInstanceId,
    antigravityInstanceId,
    acpInstanceId,
  ])(
    "sends async answer files for %s and replays the receipt after the upload is deleted",
    (instanceId) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const fs = yield* FileSystem.FileSystem;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const threadId = ThreadId.make(`runtime-async-question-files-${instanceId}`);
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${threadId}-create`),
            threadId,
            projectId: ProjectId.make("runtime-async-question-files-project"),
            title: "Async question with files",
            modelSelection: { ...modelSelection, instanceId },
            worktreePath: process.cwd(),
          }),
        );
        const { requestId } = yield* seedPendingQuestion(threadId, null, { type: "message" });
        const screenshot = {
          type: "image" as const,
          id: ChatAttachmentId.make(createPendingAttachmentId()),
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        const staged = resolveAttachmentPath({ attachmentsDir, attachment: screenshot })!;
        yield* fs.writeFile(staged, new Uint8Array([1, 2, 3]));
        const command = {
          type: "runtime-request.respond",
          commandId: CommandId.make(`${threadId}-answer`),
          threadId,
          requestId,
          answers: { color: "", sizes: ["Small"], note: "" },
          attachmentsByQuestionId: { color: [screenshot] },
        } as const;

        const rejected = yield* ThreadMessageIntake.dispatchCommand(
          {
            ...command,
            attachmentsByQuestionId: { ...command.attachmentsByQuestionId, unknown: [screenshot] },
          },
          { managesProviders: true },
        ).pipe(Effect.flip);
        assert.equal(rejected._tag, "OrchestratorCommandRejectedError");
        assert.isFalse(
          (yield* fs.readDirectory(attachmentsDir)).some((file) => file.startsWith(threadId)),
        );

        const absent = { ...screenshot, id: ChatAttachmentId.make(createAttachmentId(threadId)!) };
        const copyFile = vi.spyOn(fs, "copyFile");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            copyFile.mockRestore();
          }),
        );
        for (const [note, tag] of [
          [[screenshot], "AttachmentClaimError"],
          [[absent], "OrchestratorCommandRejectedError"],
        ] as const) {
          const invalid = yield* ThreadMessageIntake.dispatchCommand(
            {
              ...command,
              attachmentsByQuestionId: { color: [screenshot], note },
            },
            { managesProviders: true },
          ).pipe(Effect.flip);
          assert.equal(invalid._tag, tag);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
            "pending",
          );
          assert.isEmpty(copyFile.mock.calls);
          assert.isFalse(
            (yield* fs.readDirectory(attachmentsDir)).some((file) => file.startsWith(threadId)),
          );
        }

        const incomplete = yield* ThreadMessageIntake.dispatchCommand(
          {
            ...command,
            commandId: CommandId.make(`${threadId}-incomplete`),
            answers: {},
          },
          { managesProviders: true },
        ).pipe(Effect.flip);
        assert.equal(incomplete._tag, "OrchestratorCommandRejectedError");
        assert.lengthOf(copyFile.mock.calls, 1);
        assert.isTrue(yield* fs.exists(staged));
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
          "pending",
        );
        assert.isFalse(
          (yield* fs.readDirectory(attachmentsDir)).some((file) => file.startsWith(threadId)),
        );

        const accepted = yield* ThreadMessageIntake.dispatchCommand(command, {
          managesProviders: true,
        });
        const beforeReplay = yield* fs.readDirectory(attachmentsDir);
        yield* fs.remove(staged);
        const replay = yield* ThreadMessageIntake.dispatchCommand(command, {
          managesProviders: true,
        });
        assert.deepEqual(replay, { ...accepted, replayed: true });
        assert.deepEqual(
          (yield* fs.readDirectory(attachmentsDir)).sort(),
          beforeReplay.filter((entry) => !staged.endsWith(`/${entry}`)).sort(),
        );

        const answered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(answered.messages.length, 1);
        assert.equal(answered.messages[0]?.text, "Which color?\n\nWhich sizes?\nSmall");
        const attachment = answered.messages[0]?.attachments[0];
        assert(attachment !== undefined);
        assert.notEqual(attachment.id, screenshot.id);
        const turnItem = answered.turnItems.find((item) => item.type === "user_input_request");
        assert.deepEqual(turnItem?.questionAnswer?.answers, command.answers);
        assert.deepEqual(turnItem?.questionAnswer?.attachmentsByQuestionId, {
          color: [{ ...screenshot, id: attachment.id }],
        });
      }),
  );

  it.effect(
    "claims a live Claude answer once, retains its file, and adds the path only on delivery",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const fs = yield* FileSystem.FileSystem;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("runtime-live-claude-question");
        const providerSessionId = ProviderSessionId.make("runtime-live-claude-question-session");
        const selection = { ...modelSelection, instanceId: claudeInstanceId };
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("runtime-live-claude-question-create"),
            threadId,
            projectId: ProjectId.make("runtime-live-claude-question-project"),
            title: "Live attachment question",
            modelSelection: selection,
            worktreePath: process.cwd(),
          }),
        );
        const providerSession = {
          id: providerSessionId,
          driver: claudeDriver,
          providerInstanceId: claudeInstanceId,
          status: "running" as const,
          cwd: process.cwd(),
          model: selection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("runtime-live-claude-question-attached"),
              type: "provider-session.attached",
              threadId,
              occurredAt: now,
              payload: providerSession,
            },
          ],
        });
        const { requestId } = yield* seedPendingQuestion(
          threadId,
          null,
          { type: "live", providerSessionId },
          true,
        );
        const stagedAttachment = {
          type: "image" as const,
          id: ChatAttachmentId.make(createPendingAttachmentId()),
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        const staged = resolveAttachmentPath({ attachmentsDir, attachment: stagedAttachment })!;
        yield* fs.writeFile(staged, new Uint8Array([1, 2, 3]));
        const answers = { color: "Blue", sizes: ["Small"] };
        const command = {
          type: "runtime-request.respond",
          commandId: CommandId.make("runtime-live-claude-question-answer"),
          threadId,
          requestId,
          answers,
          attachmentsByQuestionId: { color: [stagedAttachment] },
        } as const;
        for (const refused of [
          { ...command, decision: "cancel" as const },
          { ...command, decision: "decline" as const },
          {
            ...command,
            attachmentsByQuestionId: { color: [stagedAttachment], sizes: [stagedAttachment] },
          },
        ]) {
          const rejected = yield* ThreadMessageIntake.dispatchCommand(refused, {
            managesProviders: true,
          }).pipe(Effect.flip);
          assert.equal(rejected._tag, "OrchestratorCommandRejectedError");
        }
        assert.isFalse(
          (yield* fs.readDirectory(attachmentsDir)).some((file) => file.startsWith(threadId)),
        );

        const incomplete = yield* ThreadMessageIntake.dispatchCommand(
          {
            ...command,
            commandId: CommandId.make(`${threadId}-incomplete`),
            answers: { color: "Blue" },
          },
          { managesProviders: true },
        ).pipe(Effect.flip);
        assert.equal(incomplete._tag, "OrchestratorCommandRejectedError");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
          "pending",
        );
        assert.isTrue(yield* fs.exists(staged));
        assert.isFalse(
          (yield* fs.readDirectory(attachmentsDir)).some((file) => file.startsWith(threadId)),
        );

        const startedCopy = yield* Deferred.make<void>();
        const finishCopy = yield* Deferred.make<void>();
        const copyFile = fs.copyFile;
        const copySpy = vi
          .spyOn(fs, "copyFile")
          .mockImplementationOnce((from, to) =>
            Deferred.succeed(startedCopy, undefined).pipe(
              Effect.andThen(Deferred.await(finishCopy)),
              Effect.andThen(copyFile(from, to)),
            ),
          );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            copySpy.mockRestore();
          }),
        );
        const respond = ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
        const waiting = yield* respond.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(startedCopy);
        const accepted = yield* respond.pipe(
          Effect.tap(() => fs.remove(staged)),
          Effect.ensuring(Deferred.succeed(finishCopy, undefined)),
        );
        assert.deepEqual(yield* Fiber.join(waiting), { ...accepted, replayed: true });

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const question = projection.turnItems.find((item) => item.type === "user_input_request");
        assert.deepEqual(question?.questionAnswer?.answers, answers);
        const claimed = question?.questionAnswer?.attachmentsByQuestionId.color?.[0];
        assert(claimed !== undefined);
        const claimedPath = resolveAttachmentPath({ attachmentsDir, attachment: claimed })!;
        assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), [claimed.id]);
        assert.deepEqual(
          (yield* fs.readDirectory(attachmentsDir)).filter((file) => file.startsWith(threadId)),
          [`${claimed.id}.png`],
        );
        assert.isTrue(yield* fs.exists(claimedPath));
        const [delivery] = yield* outbox.listByCommandId(command.commandId);
        assert.deepInclude(delivery?.request, {
          answers,
          attachmentsByQuestionId: { color: [claimed] },
        });

        const respondToRuntimeRequest = vi.fn(
          (_response: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput) => Effect.void,
        );
        const sessionSpy = vi.spyOn(sessions, "get").mockReturnValue(
          Effect.succeedSome({
            providerSession,
            respondToRuntimeRequest,
          } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            sessionSpy.mockRestore();
          }),
        );
        yield* worker.drain();
        assert.deepEqual(respondToRuntimeRequest.mock.calls, [
          [
            {
              requestId,
              answers: {
                ...answers,
                color: `Blue\n\nAttached image "screen.png": ${JSON.stringify(claimedPath)}`,
              },
            },
          ],
        ]);
      }),
  );

  it.effect("reports an answer that never reaches its provider without reopening it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("runtime-lost-answer");
      // Projected as attached, but no live session holds it, so every delivery fails.
      const providerSessionId = ProviderSessionId.make("runtime-lost-answer-session");
      const requestId = RuntimeRequestId.make("runtime-lost-answer-request");
      const nodeId = NodeId.make("runtime-lost-answer-node");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("runtime-lost-answer-create"),
          threadId,
          projectId: ProjectId.make("runtime-lost-answer-project"),
          title: "Lost answer",
          modelSelection,
          worktreePath: process.cwd(),
        }),
      );
      yield* eventSink.write({
        commandId: CommandId.make("runtime-lost-answer-seed"),
        events: [
          {
            id: EventId.make("runtime-lost-answer-session-event"),
            type: "provider-session.attached",
            threadId,
            driver,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "running",
              cwd: process.cwd(),
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          testEvents.nodeUpdated({
            id: "runtime-lost-answer-node-event",
            nodeId,
            occurredAt: now,
            payload: {
              id: nodeId,
              threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: "user_input_request",
              status: "waiting",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          }),
          testEvents.runtimeRequestUpdated({
            id: "runtime-lost-answer-request-event",
            threadId,
            nodeId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId },
              createdAt: now,
              resolvedAt: null,
            },
          }),
          testEvents.turnItemUpdated({
            id: "runtime-lost-answer-question-event",
            nodeId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make("runtime-lost-answer-question"),
              type: "user_input_request",
              threadId,
              runId: null,
              nodeId,
              ordinal: 0,
              status: "waiting",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              requestId,
              questions: [{ id: "color", header: "Color", question: "Which color?", options: [] }],
            }),
          }),
        ],
      });
      const commandId = CommandId.make("runtime-lost-answer-answer");
      const answers = { color: "Blue" };
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        answers,
      });
      const errors = orchestrator
        .getThreadProjection(threadId)
        .pipe(
          Effect.map((projection) => projection.turnItems.filter((item) => item.type === "error")),
        );

      // A delivery that can still be retried reports nothing.
      yield* worker.drain();
      assert.deepEqual(yield* errors, []);
      for (let attempt = 1; attempt < 5; attempt++) {
        yield* TestClock.adjust("30 seconds");
        yield* worker.drain();
      }

      const [deliveryEffect] = yield* outbox.listByCommandId(commandId);
      assert.equal(deliveryEffect?.request.type, "runtime-request.respond");
      assert.equal(deliveryEffect?.status, "failed");
      const failed = yield* orchestrator.getThreadProjection(threadId);
      const reported = failed.turnItems.filter((item) => item.type === "error");
      assert.equal(reported.length, 1);
      assert.equal(reported[0]?.status, "failed");
      assert.equal(reported[0]?.nodeId, nodeId);
      // The answer stays recorded; the user is not asked again.
      const request = failed.runtimeRequests.find((row) => row.id === requestId);
      assert.equal(request?.status, "resolved");
      assert.deepEqual(request?.answers, answers);
    }),
  );

  it.effect("dismisses message-capable questions directly and while settling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;

      const seedQuestion = Effect.fn("runtimeLayerTest.seedQuestion")(function* (name: string) {
        const threadId = ThreadId.make(`${name}-thread`);
        const requestId = RuntimeRequestId.make(`${name}-request`);
        const nodeId = NodeId.make(`${name}-node`);
        const itemId = TurnItemId.make(`${name}-item`);
        const now = yield* DateTime.now;
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make(`${name}-create`),
            threadId,
            projectId: ProjectId.make(`${name}-project`),
            title: "Dismissible question",
            modelSelection,
            worktreePath: process.cwd(),
          }),
        );
        yield* eventSink.write({
          commandId: CommandId.make(`${name}-seed`),
          events: [
            testEvents.nodeUpdated({
              id: `${name}-node-event`,
              nodeId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: nodeId,
                kind: "user_input_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            }),
            testEvents.runtimeRequestUpdated({
              id: `${name}-request-event`,
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            }),
            testEvents.turnItemUpdated({
              id: `${name}-item-event`,
              nodeId,
              occurredAt: now,
              payload: turnItemFixture({
                id: itemId,
                type: "user_input_request",
                threadId,
                runId: null,
                nodeId,
                ordinal: 0,
                status: "waiting",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                responseMode: "message",
                questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
              }),
            }),
          ],
        });
        return { threadId, requestId, nodeId, itemId };
      });

      const dismissed = yield* seedQuestion("runtime-dismiss-question");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("runtime-dismiss-question-command"),
        threadId: dismissed.threadId,
        requestId: dismissed.requestId,
      });
      const dismissedProjection = yield* orchestrator.getThreadProjection(dismissed.threadId);
      assert.equal(dismissedProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(dismissedProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        dismissedProjection.nodes.find((node) => node.id === dismissed.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        dismissedProjection.turnItems.find((item) => item.id === dismissed.itemId)?.status,
        "cancelled",
      );
      assert.lengthOf(dismissedProjection.messages, 0);

      const settled = yield* seedQuestion("runtime-settle-question");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-settle-question-command"),
        threadId: settled.threadId,
      });
      const settledProjection = yield* orchestrator.getThreadProjection(settled.threadId);
      assert.equal(settledProjection.thread.settledOverride, "settled");
      assert.equal(settledProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(settledProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        settledProjection.nodes.find((node) => node.id === settled.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        settledProjection.turnItems.find((item) => item.id === settled.itemId)?.status,
        "cancelled",
      );
    }),
  );
});
