import { expect, it } from "@effect/vitest";
import * as NetService from "@hobotnica/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { cli } from "../binCli.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

it.effect("voice sends the validated private bearer only to loopback and fails closed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped();
    const tokenPath = path.join(base, "userdata", "secrets", "dictation-bridge-token");
    const run = Command.runWith(cli, { version: "0.0.0" });
    const calls: string[] = [];
    const mock = HttpClient.make((request) =>
      Effect.gen(function* () {
        calls.push(request.url);
        expect(request.method).toBe("POST");
        expect(request.headers.authorization).toBe("Bearer private-token");
        expect(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).toMatchObject({
          value: { redirect: "error" },
        });
        expect(yield* HttpClient.TracerPropagationEnabled).toBe(false);
        if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON");
        expect(JSON.parse(new TextDecoder().decode(request.body.body))).toEqual({
          action: "toggle",
          threadId: "thread",
        });
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { ok: true, status: "recording" },
            { status: calls.length === 1 ? 200 : 403 },
          ),
        );
      }),
    );
    const invoke = run(["voice", "toggle", "--base-dir", base, "--thread-id", "thread"]).pipe(
      Effect.provideService(HttpClient.HttpClient, mock),
    );
    expect((yield* Effect.flip(invoke))._tag).toBe("OpenServerNotRunningError");
    const owner = yield* acquireServerOwnership(path.join(base, "userdata", "server-runtime.json"));
    const nonLoopbackState = yield* makePersistedServerRuntimeState({
      config: { host: "example.invalid", devUrl: undefined },
      port: 15222,
    });
    yield* owner.publish(nonLoopbackState);
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(tokenPath, "private-token\n", { mode: 0o600 });
    // Non-loopback bind host must fail closed without sending the private bearer.
    expect((yield* Effect.flip(invoke))._tag).toBe("VoiceControlError");
    expect(calls).toEqual([]);

    const ipv6State = yield* makePersistedServerRuntimeState({
      config: { host: "::1", devUrl: undefined },
      port: 15222,
    });
    yield* owner.publish(ipv6State);
    yield* invoke;
    expect(yield* TestConsole.logLines).toEqual(["recording"]);

    const wildcardState = yield* makePersistedServerRuntimeState({
      config: { host: "::", devUrl: undefined },
      port: 15223,
    });
    yield* owner.publish(wildcardState);
    expect((yield* Effect.flip(invoke))._tag).toBe("VoiceControlError");

    const ipv4State = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 15222,
    });
    yield* owner.publish(ipv4State);
    expect((yield* Effect.flip(invoke))._tag).toBe("VoiceControlError");
    const started = yield* Deferred.make<void>();
    const hanging = HttpClient.make(() =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const timed = yield* run(["voice", "stop", "--base-dir", base]).pipe(
      Effect.provideService(HttpClient.HttpClient, hanging),
      Effect.flip,
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("5 seconds");
    expect((yield* Fiber.join(timed))._tag).toBe("VoiceControlError");
    yield* fs.chmod(tokenPath, 0o644);
    expect((yield* Effect.flip(invoke))._tag).toBe("VoiceControlError");
    expect(calls).toEqual([
      "http://[::1]:15222/api/integrations/dictation/control",
      "http://[::1]:15223/api/integrations/dictation/control",
      "http://127.0.0.1:15222/api/integrations/dictation/control",
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(ProcessRunner.layer, NetService.layer, TestConsole.layer).pipe(
        Layer.provideMerge(layerNodePlatform),
      ),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
  ),
);
