import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS, type WsRpcGroup } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

import { rpcRequestDuration, rpcRequestsTotal, withMetrics } from "./Metrics.ts";

type WsRpcMethod = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];

// Trace queries and dashboards depend on these labels, including deviations from method prefixes.
export const RPC_AGGREGATES = {
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.getQuotaSwitchOffer]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.switchQuotaAndContinue]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.getQuotaPools]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getThreadSubagents]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.searchThreads]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.launchThread]: "orchestration",
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: "orchestrationV2",
  [ORCHESTRATION_V2_WS_METHODS.subscribeSubagentTelemetry]: "orchestrationV2",
  [WS_METHODS.claudevilleFocus]: "bridge",
  [WS_METHODS.cockpitSubscribeUiCommands]: "cockpit",
  [WS_METHODS.cockpitMarkWindowPresence]: "cockpit",
  [WS_METHODS.projectsMutate]: "orchestration",
  [WS_METHODS.projectsEnsureScratch]: "orchestration",
  [WS_METHODS.projectsCreateNew]: "orchestration",
  [WS_METHODS.projectCloneStart]: "source-control",
  [WS_METHODS.projectCloneCancel]: "source-control",
  [WS_METHODS.subscribeProjectClones]: "source-control",
  [WS_METHODS.sourceControlLookupRepository]: "source-control",
  [WS_METHODS.providerAuthStart]: "provider",
  [WS_METHODS.providerAuthRespond]: "provider",
  [WS_METHODS.providerAuthCancel]: "provider",
  [WS_METHODS.providerAuthLogout]: "provider",
  [WS_METHODS.providerAuthSubscribe]: "provider",
  [WS_METHODS.serverRefreshProviders]: "server",
  [WS_METHODS.serverUpdateSettings]: "server",
  [WS_METHODS.subscribeServerConfig]: "server",
  [WS_METHODS.threadsTurnDiff]: "vcs",
  [WS_METHODS.threadsApplyCheckpoint]: "vcs",
  [WS_METHODS.threadsVerifyGateDiff]: "vcs",
  [WS_METHODS.threadsRunVerifyGate]: "vcs",
  [WS_METHODS.threadsVerifyGateHistory]: "vcs",
  [WS_METHODS.threadsVerifyGateStatus]: "vcs",
  [WS_METHODS.systemCancelDrain]: "system",
  [WS_METHODS.systemRequestDrainAndRestart]: "system",
  [WS_METHODS.secretsAnswerRequest]: "secrets",
  [WS_METHODS.pullRequestsSummary]: "pull-requests",
  [WS_METHODS.pullRequestsChecks]: "pull-requests",
  [WS_METHODS.pullRequestsRunAction]: "pull-requests",
  [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: "pull-requests",
  [WS_METHODS.shellOpenInEditor]: "workspace",
  [WS_METHODS.shellOpenExternal]: "workspace",
  [WS_METHODS.filesystemBrowse]: "workspace",
  [WS_METHODS.workspaceAddTaskFolderRepository]: "workspace",
  [WS_METHODS.assetsCreateUrl]: "workspace",
  [WS_METHODS.assetsCreateMarkdownMediaUrls]: "workspace",
  [WS_METHODS.attachmentsCreateUploadUrl]: "workspace",
  [WS_METHODS.attachmentsDelete]: "workspace",
  [WS_METHODS.subscribeWorktreeSetup]: "vcs",
  [WS_METHODS.worktreeSetupCancel]: "vcs",
  [WS_METHODS.vcsListRefs]: "vcs",
  [WS_METHODS.vcsRemoveWorktree]: "vcs",
} as const satisfies Readonly<Record<WsRpcMethod, string>>;

const RPC_SPAN_PREFIX = "ws.rpc";
const DEFAULT_RPC_SPAN_ATTRIBUTES = {
  "rpc.transport": "websocket",
  "rpc.system": "effect-rpc",
} as const;
const RPC_METHODS_WITH_TRACING_DISABLED: ReadonlySet<string> = new Set();

/** Add after RpcScopeAuthorization to wrap authorization and record rejected calls. */
export class RpcInstrumentation extends RpcMiddleware.Service<RpcInstrumentation>()(
  "t3/server/RpcInstrumentation",
) {}

export const rpcInstrumentationLayer = Layer.succeed(RpcInstrumentation)((effect, { rpc }) => {
  const method = rpc._tag;
  const measured = effect.pipe(
    withMetrics({ counter: rpcRequestsTotal, timer: rpcRequestDuration, attributes: { method } }),
  );

  if (RPC_METHODS_WITH_TRACING_DISABLED.has(method)) {
    return measured.pipe(Effect.provideService(References.TracerEnabled, false));
  }
  // The ambient span is the socket's `GET /ws` request, open for the whole connection. Parenting
  // every call to it grows one trace past the collector's per-trace limit, which then drops it.
  return Effect.currentParentSpan.pipe(
    Effect.option,
    Effect.flatMap((connection) =>
      measured.pipe(
        Effect.withSpan(`${RPC_SPAN_PREFIX}.${method}`, {
          root: true,
          links: Option.match(connection, {
            onNone: () => [],
            onSome: (span) => [{ span, attributes: {} }],
          }),
          attributes: {
            ...DEFAULT_RPC_SPAN_ATTRIBUTES,
            "rpc.method": method,
            "rpc.aggregate": RPC_AGGREGATES[method as WsRpcMethod],
          },
        }),
      ),
    ),
  );
});
