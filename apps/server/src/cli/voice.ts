import { DictationControlAction } from "@hobotnica/contracts";
import {
  formatHostForUrl,
  isLocalLoopbackHost,
  isWildcardHost,
  normalizeHostname,
} from "@hobotnica/shared/hostClassification";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { readValidatedPrivateTokenFile } from "../security/privateTokenFile.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";
import { OpenServerNotRunningError } from "./open.ts";

class VoiceControlError extends Schema.TaggedError<VoiceControlError>()("VoiceControlError", {
  message: Schema.String,
}) {}

const decodeStatus = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    ok: Schema.Literal(true),
    status: Schema.Literals(["recording", "stopping", "cancelled"]),
  }),
);

export const voiceCommand = Command.make("voice", {
  action: Argument.Literals("action", DictationControlAction.literals),
  threadId: Flag.String("thread-id").pipe(Flag.optional),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Start, stop, toggle or cancel local voice dictation."),
  Command.withHandler(({ action, threadId, baseDir }) =>
    Effect.gen(function* () {
      const config = yield* resolveCliAuthConfig({ baseDir }, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
      if (Option.isNone(runtime))
        return yield* new OpenServerNotRunningError({ baseDir: config.baseDir });
      const { port, host } = runtime.value;
      if (port < 1 || port > 65535)
        return yield* new VoiceControlError({ message: "Invalid local server port." });
      const rawHost = host?.trim();
      let targetHost: string;
      if (!rawHost) {
        targetHost = "127.0.0.1";
      } else if (isWildcardHost(rawHost)) {
        targetHost = rawHost.includes(":") ? "[::1]" : "127.0.0.1";
      } else if (isLocalLoopbackHost(rawHost)) {
        targetHost = formatHostForUrl(normalizeHostname(rawHost));
      } else {
        return yield* new VoiceControlError({
          message: "Voice control requires a loopback server host.",
        });
      }
      const path = yield* Path.Path;
      const token = readValidatedPrivateTokenFile(
        path.join(config.secretsDir, "dictation-bridge-token"),
        {
          uid: yield* HostProcess.UserId,
          platform: yield* HostProcess.Platform,
        },
      );
      if (token === null)
        return yield* new VoiceControlError({
          message:
            "Voice token unavailable. Enable Voice Mode and check private token permissions.",
        });
      const client = yield* Effect.serviceOption(HttpClient.HttpClient);
      const send = Effect.gen(function* () {
        const http = HttpClient.withScope(yield* HttpClient.HttpClient);
        const request = HttpClientRequest.post(
          `http://${targetHost}:${port}/api/integrations/dictation/control`,
        ).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe({ action, threadId: Option.getOrUndefined(threadId) }),
        );
        const response = yield* http.execute(request);
        if (response.status !== 200)
          return yield* new VoiceControlError({
            message: `Voice control rejected (HTTP ${response.status}).`,
          });
        return yield* decodeStatus(response);
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.scoped,
        Effect.timeout("5 seconds"),
        Effect.mapError((error) =>
          error._tag === "VoiceControlError"
            ? error
            : new VoiceControlError({ message: "Local voice control request failed." }),
        ),
      );
      const response = yield* Option.isSome(client)
        ? send.pipe(Effect.provideService(HttpClient.HttpClient, client.value))
        : send.pipe(Effect.provide(FetchHttpClient.layer));
      yield* Console.log(response.status);
    }),
  ),
);
