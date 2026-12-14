import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import {
  makeDelegatedCompletionDeliveryTest,
  modelSelection,
  setupWithWorkspace,
} from "../orchestration-v2/DelegatedCompletionDelivery.testkit.ts";
import { decodeDelegatedTaskRow } from "../orchestration-v2/orchestrator/delegatedTaskReducer.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeScope, layerOrchestratorService } from "./OrchestratorMcpService.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const { layerTest } = makeDelegatedCompletionDeliveryTest();
const layer = layerOrchestratorService.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      ServerSettings.layerTest(),
    ),
  ),
  Layer.provideMerge(layerTest),
);

it.effect.each(["task_status", "hobotnica_thread_wait"] as const)(
  "settles a task whose finish never reached its parent when %s reads it",
  (tool) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        projection,
        parentThreadId,
        parentRunId,
        request,
        delegate,
        setChildRun,
      } = yield* setupWithWorkspace();
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const task = yield* delegate(request("lost"));
      // A runtime-reconcile terminal skips the run reaction, so the parent never hears of it:
      // the reaction and its retries are as good as failed.
      yield* setChildRun(task.childThreadId!, "completed");
      yield* TestClock.adjust("2 hours");
      const before = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === task.id,
      )!;
      assert.equal(decodeDelegatedTaskRow(before)._tag, "Active");
      assert.isNull(
        (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion?.delivery ??
          null,
      );

      const scope = makeScope({
        environmentId: EnvironmentId.make("environment:lost-completion"),
        requestNamespace: "provider-session:lost-completion",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:lost-completion",
          providerInstanceId: modelSelection.instanceId,
        },
      });
      const status =
        tool === "task_status"
          ? yield* service.taskStatus(scope, { taskId: task.id })
          : yield* service.waitForThread(scope, { threadId: task.childThreadId! });

      assert.propertyVal(status, "status", "completed");
      const after = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === task.id,
      )!;
      assert.equal(decodeDelegatedTaskRow(after)._tag, "Settled");
      // Settlement plans the parent's wake.
      assert.isNotNull(
        (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion?.delivery ??
          null,
      );
    }).pipe(Effect.provide(layer)),
);
