import { EnvironmentHttpApi } from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Undici from "undici";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as LocalAuth from "../security/LocalAuth.ts";
import type { PersistedServerRuntimeState } from "../serverRuntimeState.ts";

export class RunningServerControlSocketError extends Schema.TaggedError<RunningServerControlSocketError>()(
  "RunningServerControlSocketError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return "The running server has no usable owner-private Unix control socket. Use an HTTPS server origin, or restart Hobotnica with an up-to-date server and a shorter, owner-private state directory.";
  }
}

export const requireOwnerControlSocket = Effect.fn("RunningServer.requireOwnerControlSocket")(
  function* (state: PersistedServerRuntimeState, statePath: string) {
    const { controlSocketPath } = state;
    if (controlSocketPath === undefined) {
      return yield* new RunningServerControlSocketError({ cause: "No Unix control socket" });
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const uid = yield* HostProcess.UserId;
    const validSocket = yield* Effect.gen(function* () {
      const parent = yield* fs.realPath(path.dirname(statePath));
      if (uid === undefined || controlSocketPath !== path.join(parent, "local-control.sock")) {
        return false;
      }
      yield* assertNotStockT3Home(controlSocketPath);
      const ancestry = [parent];
      for (let dir = parent; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
        ancestry.unshift(path.dirname(dir));
      }
      for (const ancestor of ancestry) {
        const dir = yield* fs.lstat(ancestor);
        if (
          dir.type !== "Directory" ||
          !(Option.contains(dir.uid, 0) || Option.contains(dir.uid, uid)) ||
          ((dir.mode & 0o022) !== 0 && (dir.mode & 0o1000) === 0) ||
          (ancestor === parent && (!Option.contains(dir.uid, uid) || (dir.mode & 0o077) !== 0))
        ) {
          return false;
        }
      }
      const socket = yield* fs.lstat(controlSocketPath);
      return (
        socket.type === "Socket" && Option.contains(socket.uid, uid) && (socket.mode & 0o077) === 0
      );
    }).pipe(Effect.orElseSucceed(() => false));
    if (!validSocket) {
      return yield* new RunningServerControlSocketError({ cause: "Invalid socket or parent" });
    }
    return controlSocketPath;
  },
);

const ownerControlTransport = Effect.fn("RunningServer.ownerControlTransport")(function* (
  state: PersistedServerRuntimeState,
  statePath: string,
) {
  const platform = yield* HostProcess.Platform;
  const { controlSocketPath } = state;
  const fetchHttp = yield* FetchHttpClient.Fetch;
  if (platform !== "win32" && controlSocketPath !== undefined) {
    yield* requireOwnerControlSocket(state, statePath);
    const dispatcher = yield* Effect.acquireRelease(
      Effect.sync(() => new Undici.Agent({ connect: { socketPath: controlSocketPath } })),
      (agent) => Effect.promise(() => agent.destroy()).pipe(Effect.ignore),
    );
    const fetchSocket: typeof globalThis.fetch = (input, init) => {
      return fetchHttp(input, {
        ...init,
        // Node fetch and the installed Undici share the dispatcher protocol.
        dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
        redirect: "error",
      });
    };
    return { baseUrl: `http://127.0.0.1:${state.port}`, fetch: fetchSocket };
  }

  const protocol = URL.parse(state.origin)?.protocol;
  if (protocol !== "https:") {
    return yield* new RunningServerControlSocketError({ cause: "No private transport" });
  }
  const fetchVerified: typeof globalThis.fetch = (input, init) =>
    fetchHttp(input, { ...init, redirect: "error" });
  return { baseUrl: state.origin, fetch: fetchVerified };
});

export const serverClient = Effect.fn("RunningServer.serverClient")(function* (
  state: PersistedServerRuntimeState,
  statePath: string,
) {
  const transport = yield* ownerControlTransport(state, statePath);
  const ownerToken = yield* LocalAuth.readOwnerToken();
  return yield* HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: transport.baseUrl,
    transformClient: (client) =>
      client.pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(ownerToken)),
        HttpClient.transformResponse(Effect.provideService(FetchHttpClient.Fetch, transport.fetch)),
      ),
  }).pipe(Effect.provide(FetchHttpClient.layer));
});
