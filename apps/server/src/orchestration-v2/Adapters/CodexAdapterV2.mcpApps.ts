import { ProviderMcpSignInError, type OrchestrationV2ProviderThread } from "@hobotnica/contracts";
import { oauthCallbackUrl } from "@hobotnica/shared/oauthCallback";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";
import { MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { codexThreadRuntimeParams } from "./codexTurnStart.ts";
import type { CodexDynamicToolItem } from "./codexItemProjection.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import { isCodexThreadNotFoundError } from "./CodexAdapterV2.failures.ts";
import {
  getNativeThreadId,
  isProviderMcpSignInError,
  LOOPBACK_HOSTNAMES,
} from "./CodexAdapterV2.protocol.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexMcpApps = (ctx: CodexSessionContext) => {
  const { scope, readMcpSession, client } = ctx.adapter;
  const { pendingMcpAppCaptures, settledTurns, mcpSignIns } = ctx.state;
  const { ops } = ctx;

  const takePendingMcpAppCapture = (nativeTurnId: string, nativeItemId: string) =>
    Ref.modify(pendingMcpAppCaptures, (current) => {
      const captures = current.get(nativeTurnId);
      if (captures === undefined || !captures.has(nativeItemId)) {
        return [false, current] as const;
      }
      const remaining = new Map(captures);
      remaining.delete(nativeItemId);
      const updated = new Map(current);
      if (remaining.size === 0) updated.delete(nativeTurnId);
      else updated.set(nativeTurnId, remaining);
      return [true, updated] as const;
    });

  /**
   * The item stays running until then, which keeps the run's event
   * ingestion open past turn/completed; it runs off the notification
   * reader so a slow server cannot stall other events.
   */
  const captureMcpApp = Effect.fn("CodexAdapterV2.captureMcpApp")(function* (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
    resourceUri: string,
  ) {
    // Registered before it can run, so a turn ending right away sees it.
    const started = yield* Deferred.make<void>();
    const fiber = yield* Deferred.await(started).pipe(
      Effect.andThen(captureMcpAppItem(context, nativeTurnId, item, resourceUri)),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    yield* Ref.update(pendingMcpAppCaptures, (current) => {
      const updated = new Map(current);
      updated.set(
        nativeTurnId,
        new Map(current.get(nativeTurnId) ?? []).set(item.id, { item, fiber }),
      );
      return updated;
    });
    yield* Deferred.succeed(started, undefined);
  });

  const captureMcpAppItem = (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
    _resourceUri: string,
  ) =>
    Effect.uninterruptibleMask(() =>
      Effect.gen(function* () {
        const reference = undefined;
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, item);
        // Clear before emitting; ingestion rechecks pending work after each event.
        if (!(yield* takePendingMcpAppCapture(nativeTurnId, item.id))) {
          return;
        }
        const turnItem =
          reference === undefined || artifacts.turnItem.type !== "dynamic_tool"
            ? artifacts.turnItem
            : {
                ...artifacts.turnItem,
                output: {
                  [MCP_APP_OUTPUT_KEY]: reference,
                  result:
                    item.status === "failed" ? { ...item.result, isError: true } : item.result,
                },
              };
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem,
        });
        if ((yield* Ref.get(settledTurns)).has(nativeTurnId)) {
          yield* ops.releaseSettledTurnIfIdle(nativeTurnId);
        }
      }),
    );

  const terminalizeMcpAppCaptures = Effect.fn("CodexAdapterV2.terminalizeMcpAppCaptures")(
    function* (context: ActiveCodexTurnContext, nativeTurnId: string) {
      const captures = (yield* Ref.get(pendingMcpAppCaptures)).get(nativeTurnId);
      if (captures === undefined) return;
      for (const { item, fiber } of captures.values()) {
        if (!(yield* takePendingMcpAppCapture(nativeTurnId, item.id))) continue;
        yield* Fiber.interrupt(fiber);
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, item);
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: artifacts.turnItem,
        });
      }
    },
  );

  const mcpAppsError = (detail: string) => (cause: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_PROVIDER,
      detail,
      payload: cause,
    });

  // Codex unloads idle threads; MCP requests against one fail until it is resumed.
  // The session's model and cwd belong to whichever thread opened this shared
  // app-server, so leave them out: Codex resumes with the thread's saved settings
  // and loads that workspace's project MCP servers.
  const withLoadedThread = <A, E, R>(
    providerThread: OrchestrationV2ProviderThread,
    threadId: string,
    request: Effect.Effect<A, E, R>,
  ) =>
    request.pipe(
      Effect.catchIf(isCodexThreadNotFoundError, () =>
        Effect.all([
          readMcpSession(providerThread.appThreadId),
          ops.readStdioMcpServers(undefined),
        ]).pipe(
          Effect.flatMap(([mcpSession, stdioMcpServers]) =>
            ops.resumeNativeThread(threadId, {
              excludeTurns: true,
              ...codexThreadRuntimeParams({
                threadId: providerThread.appThreadId,
                mcpSession,
                stdioMcpServers,
              }),
            }),
          ),
          Effect.andThen(request),
        ),
      ),
    );

  const mcpApps: ProviderAdapter.ProviderAdapterV2McpApps = {
    listTools: Effect.fn("CodexAdapterV2.listTools")(
      function* (toolsInput) {
        const threadId = yield* getNativeThreadId(toolsInput.providerThread);
        const response = yield* withLoadedThread(
          toolsInput.providerThread,
          threadId,
          ops.ensureInitialized.pipe(
            Effect.andThen(
              client.request("mcpServerStatus/list", {
                threadId,
                serverName: toolsInput.server,
                detail: "toolsAndAuthOnly",
              }),
            ),
          ),
        );
        const server = response.data.find((entry) => entry.name === toolsInput.server);
        return Object.values(server?.tools ?? {});
      },
      Effect.mapError(mcpAppsError("Failed to list Codex MCP tools.")),
    ),
    callTool: Effect.fn("CodexAdapterV2.callTool")(
      function* (callInput) {
        const threadId = yield* getNativeThreadId(callInput.providerThread);
        const response = yield* withLoadedThread(
          callInput.providerThread,
          threadId,
          ops.ensureInitialized.pipe(
            Effect.andThen(
              client.request("mcpServer/tool/call", {
                threadId,
                server: callInput.server,
                tool: callInput.tool,
                arguments: callInput.arguments as Schema.Json,
              }),
            ),
          ),
        );
        return {
          content: response.content,
          ...(response.structuredContent === undefined
            ? {}
            : { structuredContent: response.structuredContent }),
          ...(response.isError === true ? { isError: true } : {}),
          ...(response._meta === undefined ? {} : { _meta: response._meta }),
        };
      },
      Effect.mapError(mcpAppsError("Codex MCP tool call failed.")),
    ),
    readResource: Effect.fn("CodexAdapterV2.readResource")(
      function* (readInput) {
        const threadId = yield* getNativeThreadId(readInput.providerThread);
        const response = yield* withLoadedThread(
          readInput.providerThread,
          threadId,
          ops.ensureInitialized.pipe(
            Effect.andThen(
              client.request("mcpServer/resource/read", {
                threadId,
                server: readInput.server,
                uri: readInput.uri,
              }),
            ),
          ),
        );
        return { contents: response.contents };
      },
      Effect.mapError(mcpAppsError("Codex MCP resource read failed.")),
    ),
  };

  const mcpSignIn: CodexOps["mcpSignIn"] = {
    start: Effect.fn("CodexAdapterV2.mcpSignIn.start")(
      function* ({ providerThread, server }) {
        const threadId = yield* getNativeThreadId(providerThread);
        // A notice can outlive its problem, as when another client signed the server in.
        const status = yield* ops.ensureInitialized.pipe(
          Effect.andThen(
            withLoadedThread(
              providerThread,
              threadId,
              client.request("mcpServerStatus/list", {
                serverName: server,
                threadId,
                detail: "toolsAndAuthOnly",
              }),
            ),
          ),
          Effect.orElseSucceed(() => ({ data: [] })),
        );
        if (status.data.some((entry) => entry.runtimeStatus === "connected")) {
          return { authorizationUrl: null };
        }
        // With the thread, Codex reconnects the server there once the sign-in succeeds.
        const { authorizationUrl } = yield* ops.ensureInitialized.pipe(
          Effect.andThen(
            withLoadedThread(
              providerThread,
              threadId,
              client.request("mcpServer/oauth/login", { name: server, threadId }),
            ),
          ),
        );
        const params = yield* Effect.try({
          try: () => new URL(authorizationUrl).searchParams,
          catch: () =>
            new ProviderMcpSignInError({
              server,
              detail: `Codex returned a sign-in page for ${server} that Hobotnica can't open.`,
            }),
        });
        const redirectUri = params.get("redirect_uri");
        const state = params.get("state");
        if (redirectUri !== null && state !== null) {
          mcpSignIns.set(server, {
            redirectUri,
            state,
            succeeded: yield* Deferred.make<boolean>(),
          });
        }
        return { authorizationUrl };
      },
      Effect.mapError((cause) =>
        isProviderMcpSignInError(cause)
          ? cause
          : new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CODEX_PROVIDER,
              detail: "Failed to start a Codex MCP sign-in.",
              payload: cause,
            }),
      ),
    ),
    complete: Effect.fn("CodexAdapterV2.mcpSignIn.complete")(function* ({ server, callbackUrl }) {
      const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
      const signIn = mcpSignIns.get(server);
      if (signIn === undefined) return yield* fail(`Start the sign-in to ${server} again.`);
      // A browser on this machine may already have opened Codex's callback page.
      let delivered = true;
      if (!(yield* Deferred.isDone(signIn.succeeded))) {
        const callback = yield* Effect.try({
          try: () => oauthCallbackUrl(callbackUrl, signIn.redirectUri, signIn.state),
          catch: () =>
            fail(
              "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
            ),
        });
        if (!LOOPBACK_HOSTNAMES.has(callback.hostname)) {
          return yield* fail(
            `Codex takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`,
          );
        }
        // Codex listens on the machine it runs on, which may not be the browser's. Its
        // listener closes once a browser reached it, so a refused request can still win.
        delivered = yield* HttpClient.get(callback).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.timeout("10 seconds"),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }
      const succeeded = yield* Deferred.await(signIn.succeeded).pipe(
        Effect.timeoutOrElse({
          duration: delivered ? "30 seconds" : "2 seconds",
          orElse: () =>
            Effect.fail(
              fail(
                delivered
                  ? `Codex didn't finish the sign-in to ${server}. Start again.`
                  : `Codex didn't take the sign-in to ${server}. Start again.`,
              ),
            ),
        }),
      );
      // A newer start may have replaced this sign-in while it finished.
      if (mcpSignIns.get(server) === signIn) mcpSignIns.delete(server);
      if (!succeeded) {
        return yield* fail(`${server} didn't accept the sign-in. Start again.`);
      }
    }),
  };

  return { captureMcpApp, terminalizeMcpAppCaptures, mcpApps, mcpSignIn } satisfies Pick<
    CodexOps,
    "captureMcpApp" | "terminalizeMcpAppCaptures" | "mcpApps" | "mcpSignIn"
  >;
};
