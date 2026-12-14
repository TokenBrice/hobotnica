import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import {
  CODEX_DRIVER_KIND,
  CodexProviderCapabilitiesV2,
} from "../orchestration-v2/Adapters/codexIdentity.ts";

// This module stays light: tests that only need a platform must not load the orchestrator graph.
// The orchestrator harness lives in orchestration-v2/testkit/ProviderReplayHarness.ts.

/** Node file system, path, child processes, and crypto: what most server tests run on. */
export const layerNodePlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** A server config rooted in a fresh temp directory named with `prefix`. */
export const configTest = (prefix: string) => ServerConfig.layerTest(process.cwd(), { prefix });

/** A Codex adapter for orchestrator tests that never open a provider session. */
export const makeStubAdapter = (
  dieLabel: string,
  overrides: Partial<ProviderAdapter.ProviderAdapterV2["Service"]> = {},
): ProviderAdapter.ProviderAdapterV2["Service"] =>
  ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX_DRIVER_KIND,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die(dieLabel),
    ...overrides,
  }) as ProviderAdapter.ProviderAdapterV2["Service"];
