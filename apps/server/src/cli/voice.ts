import { DictationControlAction, VoiceDeviceId, VoiceLanguage } from "@hobotnica/contracts";
import { listensOnLoopback } from "@hobotnica/shared/hostClassification";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { sanitizeExternalText } from "../bridge/externalText.ts";
import { readValidatedPrivateTokenFile } from "../security/privateTokenFile.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import { baseDirFlag, resolveCliPaths } from "./config.ts";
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

const decodeRejection = HttpClientResponse.schemaBodyJson(Schema.Struct({ error: Schema.String }));

const rejectionMessage = Effect.fn("cli.voice.rejectionMessage")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const detail = yield* decodeRejection(response).pipe(
    Effect.map(({ error }) => sanitizeExternalText(error, 200).trim()),
    Effect.orElseSucceed(() => ""),
  );
  const status = `Voice control rejected (HTTP ${response.status})`;
  return detail ? `${status}: ${detail}` : `${status}.`;
});

export const voiceCommand = Command.make("voice", {
  action: Argument.Literals("action", DictationControlAction.literals),
  threadId: Flag.String("thread-id").pipe(
    Flag.withDescription("Thread to dictate into. Defaults to the focused Cockpit pane."),
    Flag.optional,
  ),
  language: Flag.String("language").pipe(
    Flag.withAlias("l"),
    Flag.withSchema(VoiceLanguage),
    Flag.withDescription("Spoken language for this recording, such as en, sr-Latn or auto."),
    Flag.optional,
  ),
  deviceId: Flag.String("device-id").pipe(
    Flag.withSchema(VoiceDeviceId),
    Flag.withDescription("Microphone for this recording."),
    Flag.optional,
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Start, stop, toggle or cancel local voice dictation."),
  Command.withHandler(({ action, threadId, language, deviceId, baseDir }) =>
    Effect.gen(function* () {
      // Taken first, so the server can order a press and release that arrive swapped.
      const issuedAtMs = yield* Clock.currentTimeMillis;
      const config = yield* resolveCliPaths({ baseDir });
      const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
      if (Option.isNone(runtime))
        return yield* new OpenServerNotRunningError({ baseDir: config.baseDir });
      const { port, host } = runtime.value;
      if (port < 1 || port > 65535)
        return yield* new VoiceControlError({ message: "Invalid local server port." });
      const rawHost = host?.trim();
      if (!listensOnLoopback(rawHost)) {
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
          `${resolveLocalOrigin(rawHost, port)}/api/integrations/dictation/control`,
        ).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe({
            action,
            threadId: Option.getOrUndefined(threadId),
            language: Option.getOrUndefined(language),
            deviceId: Option.getOrUndefined(deviceId),
            issuedAtMs,
          }),
        );
        const response = yield* http.execute(request);
        if (response.status !== 200)
          return yield* new VoiceControlError({ message: yield* rejectionMessage(response) });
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
