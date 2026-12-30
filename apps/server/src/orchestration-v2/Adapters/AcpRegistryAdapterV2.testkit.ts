import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AcpRegistrySettings } from "@hobotnica/provider-acp-registry/settings";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistryTestkit from "../ProviderAdapterRegistry.testkit.ts";
import type { ProviderReplayGate } from "@hobotnica/provider-testing/replayGate";
import type { OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";
import {
  type AcpReplayTranscript,
  AcpReplayTranscriptDecodeError,
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapterV2.testkit.ts";
import {
  ACP_REGISTRY_DEFAULT_INSTANCE_ID,
  ACP_REGISTRY_PROVIDER,
  makeAcpRegistryAdapterV2,
} from "@hobotnica/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@hobotnica/provider-acp-registry/server/AcpRegistrySupport";
import { bundledReplayAgentPath } from "../../testUtils/bundledAcpAgents.ts";
import { layerNodePlatform } from "../../testUtils/layers.ts";

const REPLAY_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  agentId: "replay-agent",
  authMethodId: "replay",
});

function layerAcpRegistryProviderAdapterRegistryReplay(
  transcript: AcpReplayTranscript,
  options: { readonly replayGate?: ProviderReplayGate } = {},
) {
  const layerHost = TestProviderHost.layer().pipe(Layer.provide(layerNodePlatform));

  return ProviderAdapterRegistryTestkit.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const replayGate = options.replayGate;
      const replayDir = yield* fileSystem
        .makeTempDirectoryScoped({
          prefix: `hobotnica-orchestration-v2-acp-registry-replay-${transcript.scenario}-`,
        })
        .pipe(Effect.orDie);
      const statusPath = path.join(replayDir, "status.json");
      // Runs before the directory is removed, and after the session manager released its
      // sessions: a failure inside its shutdown is only logged.
      yield* Effect.addFinalizer(() =>
        makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript).pipe(Effect.orDie),
      );
      const scriptPath = yield* bundledReplayAgentPath;
      const adapter = yield* makeAcpRegistryAdapterV2({
        instanceId: ACP_REGISTRY_DEFAULT_INSTANCE_ID,
        settings: REPLAY_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath,
          childProcessSpawner,
          fileSystem,
          ...(replayGate === undefined ? {} : { replayGate }),
        }),
      });
      return [adapter];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerHost,
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
          resolve: () => Effect.die("ACP registry resolver must not run during replay"),
        }),
      ),
    ),
    // Held inbound lines must not outlive the scenario and wedge teardown.
    Layer.merge(
      Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.sync(() => options.replayGate?.releaseAll())),
      ),
    ),
  );
}

export const AcpRegistryOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  AcpReplayTranscript,
  AcpReplayTranscriptDecodeError
> = {
  driver: ACP_REGISTRY_PROVIDER,
  decodeTranscript: (transcript) =>
    decodeAcpReplayTranscript(transcript, ACP_REGISTRY_PROVIDER, {
      retargetProvider: true,
    }),
  makeProviderAdapterRegistryLayer: layerAcpRegistryProviderAdapterRegistryReplay,
};
