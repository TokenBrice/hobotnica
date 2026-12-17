import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import * as SqliteTestkit from "../../persistence/Sqlite.testkit.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeStubAdapter } from "../../testUtils/layers.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/codexIdentity.ts";
import * as CommandPolicy from "../CommandPolicy.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as ContextHandoffService from "../ContextHandoffService.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as EventSinkTestkit from "../EventSink.testkit.ts";
import * as EventStoreTestkit from "../EventStore.testkit.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistryTestkit from "../ProviderAdapterRegistry.testkit.ts";
import { ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import * as ProviderSwitchService from "../ProviderSwitchService.ts";
import { rootTurnRunning } from "../ProviderTurnStartService.testkit.ts";
import { RuntimePolicyV2 } from "../RuntimePolicy.ts";
import * as ThreadForkService from "../ThreadForkService.ts";
import { commands, events } from "../testkit/OrchestrationBuilders.ts";

it.effect.each(["queue", "restart"] as const)(
  "uses only the runtime directory for a %s during a turn",
  (mode) => {
    const adapter = makeStubAdapter("dispatch must not run a provider");
    const resolveCwd = vi.fn(() => Effect.succeed("/project"));
    const resolve = vi.fn(() => Effect.die("dispatch must not load the provider policy"));
    const layer = Orchestrator.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          CommandPolicy.layer,
          CommandReceiptStore.layer,
          ContextHandoffService.layer,
          EffectOutbox.layer,
          EventSinkTestkit.layer,
          ProjectStore.layer,
          ProviderSwitchService.layer,
          ServerSettings.layerTest(),
          ThreadForkService.layer,
          Layer.succeed(RuntimePolicyV2, { resolveCwd, resolve }),
          Layer.mock(ProviderSessionManagerV2)({
            get: () =>
              Effect.succeedSome({
                providerSession: { capabilities: CodexProviderCapabilitiesV2 },
              } as never),
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          IdAllocator.layer,
          EventStoreTestkit.layer,
          ProjectionStore.layer,
          ProviderAdapterRegistryTestkit.layerSingle(adapter),
        ),
      ),
      Layer.provide(SqliteTestkit.layerMemory),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:dispatch-cwd");
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:dispatch-cwd"),
          title: "Dispatch",
          modelSelection: { instanceId: adapter.instanceId, model: "test-model" },
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("first"),
          text: "First",
        }),
      );
      const { runs, attempts } = yield* projections.getThreadProjection(threadId);
      const run = runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply(
        events.runUpdated({
          id: "running",
          occurredAt: now,
          runId: run.id,
          payload: { ...run, status: "running", startedAt: now },
        }),
      );
      yield* projections.apply(rootTurnRunning(threadId, attempts[0]!, 1, now));

      resolveCwd.mockClear();
      resolveCwd.mockReturnValue(Effect.succeed("/resolved"));
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(mode),
          threadId,
          messageId: MessageId.make(mode),
          text: "Next",
          dispatchMode:
            mode === "queue"
              ? { type: "queue_after_active" }
              : { type: "restart_active", targetRunId: run.id },
        }),
      );
      assert.lengthOf(resolveCwd.mock.calls, 1);
      assert.isEmpty(resolve.mock.calls);
      const { checkpointScopes } = yield* projections.getThreadProjection(threadId);
      assert.include(
        checkpointScopes.map(({ cwd }) => cwd),
        "/resolved",
      );
    }).pipe(Effect.provide(layer));
  },
);
