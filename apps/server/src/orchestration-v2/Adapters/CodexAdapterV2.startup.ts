import { brokenRuntimeError } from "../../provider/providerCompatibility.ts";
import { buildCodexInitializeParams } from "../../provider/CodexProvider.ts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "@hobotnica/shared/mcpApp";
import { compareSemverVersions, parseSemver } from "@hobotnica/shared/semver";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import {
  CodexAppServerRetiredError,
  CODEX_APP_SERVER_REQUEST_DEADLINE,
  CodexAppServerUnresponsiveError,
} from "./CodexAdapterV2.failures.ts";
import type { CodexOps, CodexStartupContext } from "./CodexAdapterV2.session.ts";

// Initialize normally answers in under a second; leave room for a slow first launch.
const CODEX_INITIALIZE_TIMEOUT = "30 seconds";
const CODEX_CLIENT_CAPABILITIES = {
  experimentalApi: true,
  optOutNotificationMethods: ["turn/diff/updated"],
  extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
} as const;

export const makeCodexStartup = (ctx: CodexStartupContext) => {
  const { client, adapterOptions } = ctx.adapter;
  const { initializePermit, initialized, initializeTimeout, events } = ctx.state;
  const { input } = ctx;

  const ensureInitialized = initializePermit.withPermit(
    Effect.gen(function* () {
      const alreadyInitialized = yield* Ref.get(initialized);
      if (alreadyInitialized) {
        return;
      }
      const timedOut = yield* Ref.get(initializeTimeout);
      if (timedOut !== undefined) return yield* timedOut;

      const userAgent = yield* client
        .request("initialize", {
          clientInfo: buildCodexInitializeParams().clientInfo,
          capabilities: CODEX_CLIENT_CAPABILITIES,
        })
        .pipe(
          Effect.map((response) => response.userAgent),
          Effect.catchTags({
            // Interruption can leave Codex initialized before the local flag is set.
            CodexAppServerRequestError: (error) =>
              error.code === -32600 && error.errorMessage === "Already initialized"
                ? Effect.succeed(null)
                : Effect.fail(error),
          }),
          // A hung app-server never answers, and every thread on this shared
          // session waits behind the permit. Failing the event stream retires
          // the session, so the next turn spawns a fresh app-server.
          Effect.timeoutOrElse({
            duration: CODEX_INITIALIZE_TIMEOUT,
            orElse: () => {
              const error = new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause: `Codex app-server did not answer initialize within ${CODEX_INITIALIZE_TIMEOUT}.`,
              });
              return Ref.set(initializeTimeout, error).pipe(
                Effect.andThen(Queue.fail(events, error)),
                Effect.andThen(Effect.fail(error)),
              );
            },
          }),
        );
      const version = userAgent && /\/(\S+)/u.exec(userAgent)?.[1];
      const parsedVersion = version ? parseSemver(version) : null;
      if (version && parsedVersion) {
        // The 0.156.1 replay echoes client ids. Waiting for an echo on older CLIs requeues delivered steers.
        ctx.cell.echoesSteerClientId = compareSemverVersions(version, "0.156.1") >= 0;
        // Early 0.163 prereleases still reject a feature table.
        ctx.cell.supportsCompactionThreshold =
          parsedVersion.major > 0 ||
          parsedVersion.minor > 163 ||
          (parsedVersion.minor === 163 && parsedVersion.prerelease.length === 0);
        ctx.cell.compactionKeepsAdditionalContext =
          parsedVersion.major > 0 || parsedVersion.minor >= 171;
      }
      const advisory =
        version && adapterOptions.compatibility
          ? yield* adapterOptions.compatibility(version)
          : undefined;
      const refused =
        version &&
        brokenRuntimeError({
          instanceId: adapterOptions.instanceId,
          name: "Codex",
          version,
          advisory,
        });
      if (refused) return yield* refused;
      yield* client.notify("initialized", undefined);
      yield* Ref.set(initialized, true);
    }),
  );

  // The session manager retires the app-server once buffered events drain and the queue fails.
  const retireAppServer = (cause: unknown, clean = false) =>
    Effect.suspend(() => {
      ctx.cell.retired = true;
      if (clean) return Queue.end(events);
      return Queue.fail(
        events,
        new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: CODEX_PROVIDER,
          providerSessionId: input.providerSessionId,
          cause,
        }),
      );
    });

  const rejectIfRetired = Effect.suspend(() =>
    ctx.cell.retired ? Effect.fail(new CodexAppServerRetiredError()) : Effect.void,
  );

  // The outcome of an unanswered request is unknown, so it fails rather than retries.
  const withAppServerDeadline =
    (method: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: CODEX_APP_SERVER_REQUEST_DEADLINE,
          orElse: () => {
            const error = new CodexAppServerUnresponsiveError({ method });
            return retireAppServer(error).pipe(Effect.andThen(Effect.fail(error)));
          },
        }),
      );

  // Read per thread: a workspace's project config can add its own servers.
  const readThreadConfig = (cwd: string | null | undefined) =>
    ensureInitialized.pipe(
      Effect.andThen(
        client.request("config/read", {
          ...(cwd == null ? {} : { cwd }),
          includeLayers: false,
        }),
      ),
      Effect.map((response) => response.config),
      Effect.catch(() => Effect.logDebug("Codex config read failed.").pipe(Effect.as(undefined))),
      withAppServerDeadline("config/read"),
    );

  return {
    ensureInitialized,
    retireAppServer,
    rejectIfRetired,
    withAppServerDeadline,
    readThreadConfig,
  } satisfies Pick<
    CodexOps,
    | "ensureInitialized"
    | "retireAppServer"
    | "rejectIfRetired"
    | "withAppServerDeadline"
    | "readThreadConfig"
  >;
};
