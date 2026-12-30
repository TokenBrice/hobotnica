import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import { pipe } from "effect/Function";
import { codexAppServerEnvironment } from "../../provider/CodexProvider.ts";
import { CodexSettings, ThreadId } from "@hobotnica/contracts";
import { AgentScope } from "@hobotnica/shared/AgentScope";
import { resolveSpawnCommand } from "@hobotnica/shared/shell";
import { THREAD_ID_ENV } from "@hobotnica/shared/mcpIdentity";
import type { OrchestrationV2ProviderSession, ProviderInstanceId } from "@hobotnica/contracts";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexProtocol from "effect-codex-app-server/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../provider/EventNdjsonLogger.ts";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import { codexAppServerArgs, resolveCodexLaunchArgs } from "../../provider/codexLaunchArgs.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";

export function toProtocolError(
  detail: string,
  payload?: unknown,
): ProviderAdapter.ProviderAdapterProtocolError {
  return new ProviderAdapter.ProviderAdapterProtocolError({
    driver: CODEX_PROVIDER,
    detail,
    ...(payload === undefined ? {} : { payload }),
  });
}

export interface CodexAppServerClientFactoryShape {
  readonly open: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly providerSessionId: OrchestrationV2ProviderSession["id"];
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly settings: CodexSettings;
    readonly environment: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexClient.CodexAppServerClient["Service"],
    ProviderAdapter.ProviderAdapterOpenSessionError,
    Scope.Scope
  >;
}

export class CodexAppServerClientFactory extends Context.Service<
  CodexAppServerClientFactory,
  CodexAppServerClientFactoryShape
>()("hobotnica/orchestration-v2/Adapters/codexAppServer/CodexAppServerClientFactory") {}

// Without a deadline the spawner waits indefinitely for a process that ignores SIGTERM.
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds";

export const makeCodexAppServerSpawnCommand = Effect.fn(
  "CodexAdapterV2.makeCodexAppServerSpawnCommand",
)(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly threadId?: string | undefined;
}) {
  const launch = yield* (yield* AgentScope).wrap({
    command: input.command,
    args: input.args,
    name: "codex",
    threadId: input.threadId,
    env: input.env,
    shared: true,
  });
  const spawnCommand = yield* resolveSpawnCommand(launch.command, launch.args, {
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
  });
  const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
    shell: spawnCommand.shell,
    forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
  });
  return { command, unit: launch.unit };
});

function readCodexProtocolPath(value: unknown, ...path: ReadonlyArray<string>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

const CODEX_THREAD_ENV_CONFIG_KEY = `shell_environment_policy.set.${THREAD_ID_ENV}`;

const MAX_ROUTED_THREADS = 2_048;
const MAX_ROUTED_REQUESTS = 4_096;

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * One app-server serves every Codex thread on an instance, so each frame is routed to the
 * T3 thread it belongs to. Frames tied to no thread, such as `initialize`, go to the global log.
 */
function makeCodexProtocolThreadRouter() {
  const threadIdsByNativeId = new Map<string, ThreadId>();
  const threadIdsByRequest = new Map<string, ThreadId>();
  return (direction: "incoming" | "outgoing", frame: unknown): ThreadId | null => {
    const id = readCodexProtocolPath(frame, "id");
    const method = readCodexProtocolPath(frame, "method");
    const isRequest = typeof method === "string";
    const requestKey =
      typeof id === "string" || typeof id === "number"
        ? `${isRequest === (direction === "outgoing") ? "client" : "server"}:${id}`
        : undefined;
    if (!isRequest) {
      if (requestKey === undefined) return null;
      const threadId = threadIdsByRequest.get(requestKey);
      threadIdsByRequest.delete(requestKey);
      const nativeThreadId = readCodexProtocolPath(frame, "result", "thread", "id");
      if (threadId !== undefined && typeof nativeThreadId === "string") {
        setBoundedMap(threadIdsByNativeId, nativeThreadId, threadId, MAX_ROUTED_THREADS);
      }
      return threadId ?? null;
    }

    const params = readCodexProtocolPath(frame, "params");
    const configuredThreadId = readCodexProtocolPath(params, "config", CODEX_THREAD_ENV_CONFIG_KEY);
    const nativeThreadId =
      readCodexProtocolPath(params, "threadId") ?? readCodexProtocolPath(params, "thread", "id");
    let threadId =
      typeof configuredThreadId === "string"
        ? ThreadId.make(configuredThreadId)
        : typeof nativeThreadId === "string"
          ? threadIdsByNativeId.get(nativeThreadId)
          : undefined;
    if (threadId === undefined && typeof nativeThreadId === "string") {
      const parentNativeThreadId = readCodexProtocolPath(
        params,
        "thread",
        "source",
        "subAgent",
        "thread_spawn",
        "parent_thread_id",
      );
      threadId =
        typeof parentNativeThreadId === "string"
          ? threadIdsByNativeId.get(parentNativeThreadId)
          : undefined;
      if (threadId !== undefined) {
        setBoundedMap(threadIdsByNativeId, nativeThreadId, threadId, MAX_ROUTED_THREADS);
      }
    }
    if (threadId !== undefined && requestKey !== undefined) {
      setBoundedMap(threadIdsByRequest, requestKey, threadId, MAX_ROUTED_REQUESTS);
    }
    if (
      typeof nativeThreadId === "string" &&
      (method === "thread/closed" || method === "thread/archive")
    ) {
      threadIdsByNativeId.delete(nativeThreadId);
    }
    return threadId ?? null;
  };
}

export function makeCodexAppServerProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): CodexClient.CodexAppServerClientOptions["logger"] | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  const routeThread = makeCodexProtocolThreadRouter();
  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    const threadId = event.stage === "decoded" ? routeThread(event.direction, event.payload) : null;
    return nativeEventLogger
      .write(
        {
          provider: CODEX_PROVIDER,
          protocol: "codex.app-server",
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: redactCodexProtocolValue(boundProviderEventForLogging(event)),
        },
        threadId,
      )
      .pipe(Effect.ignore);
  };
}

function redactCodexProtocolValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactCodexProtocolValue);
  }
  if (value === null || typeof value !== "object") {
    if (typeof value !== "string") {
      return value;
    }
    if (/^Bearer\s+/i.test(value)) {
      return "[REDACTED]";
    }
    const trimmed = value.trim();
    if (
      !(
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      )
    ) {
      return value;
    }
    try {
      return pipe(
        JSON.parse(trimmed) as unknown,
        boundProviderEventForLogging,
        redactCodexProtocolValue,
        JSON.stringify,
      );
    } catch {
      return value;
    }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [
      key,
      isSensitiveCodexProtocolKey(key) ? "[REDACTED]" : redactCodexProtocolValue(nested),
    ]),
  );
}

function isSensitiveCodexProtocolKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return (
    normalized.endsWith("authorization") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("token") ||
    normalized.endsWith("password") ||
    normalized.endsWith("secret")
  );
}

export const layerAppServerClientFactoryWithSpawn = (
  spawn: Parameters<typeof NodeChildProcessSpawner.layerWithSpawn>[0],
) =>
  Layer.effect(
    CodexAppServerClientFactory,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
      const agentScope = yield* AgentScope;

      return CodexAppServerClientFactory.of({
        open: Effect.fn("CodexAdapterV2.open")(function* (input) {
          const scope = yield* Scope.Scope;
          const environment = {
            ...codexAppServerEnvironment(input.environment),
            ...(input.settings.homePath ? { CODEX_HOME: input.settings.homePath } : {}),
          };
          const { command, unit } = yield* makeCodexAppServerSpawnCommand({
            command: input.settings.binaryPath || "codex",
            args: codexAppServerArgs(
              resolveCodexLaunchArgs(input.settings.launchArgs, input.environment),
            ),
            env: environment,
            threadId: input.threadId,
          }).pipe(Effect.provideService(AgentScope, agentScope));
          // Finalizers run in reverse order. Reap detached work after the shared app-server exits.
          if (unit !== undefined) yield* Scope.addFinalizer(scope, agentScope.stop(unit));
          let child: NodeChildProcessSpawner.SpawnedChildProcess | undefined;
          const spawner = yield* Layer.build(
            NodeChildProcessSpawner.layerWithSpawn((...args) => {
              const spawned = spawn(...args);
              child ??= spawned;
              return spawned;
            }),
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
          const handle = yield* Context.get(spawner, ChildProcessSpawner.ChildProcessSpawner)
            .spawn(command)
            .pipe(
              Effect.provideService(Scope.Scope, scope),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterOpenSessionError({
                    driver: CODEX_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    cause,
                  }),
              ),
            );
          const protocolLogger = makeCodexAppServerProtocolLogger({
            nativeEventLogger,
            providerSessionId: input.providerSessionId,
          });
          const stdin = child?.stdin;
          if (stdin == null) {
            return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: CODEX_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause: toProtocolError("Codex app-server has no stdin pipe."),
            });
          }
          const context = yield* Layer.build(
            CodexClient.layerChildProcess(handle, {
              logIncoming: protocolLogger !== undefined,
              logOutgoing: protocolLogger !== undefined,
              ...(protocolLogger === undefined ? {} : { logger: protocolLogger }),
            }),
          ).pipe(
            Effect.provideService(CodexProtocol.CodexAppServerOutputWriter, (frame) =>
              CodexProtocol.writeCodexAppServerFrame(stdin, frame),
            ),
          );
          return yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
            Effect.provide(context),
          );
        }),
      });
    }),
  );
