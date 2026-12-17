import * as Console from "effect/Console";
import { ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { serverClient } from "./runningServer.ts";

export class OpenServerNotRunningError extends Schema.TaggedError<OpenServerNotRunningError>()(
  "OpenServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No running Hobotnica server uses ${this.baseDir}. Start Hobotnica, then retry.`;
  }
}

export class OpenLaunchNonceError extends Schema.TaggedError<OpenLaunchNonceError>()(
  "OpenLaunchNonceError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `Could not mint a fresh launch URL from ${this.origin}.`;
  }
}

const printFlag = Flag.Boolean("print").pipe(
  Flag.withDescription("Print the fresh launch URL instead of opening a browser."),
  Flag.withDefault(false),
);

export const openCommand = Command.make("open", {
  ...authLocationFlags,
  print: printFlag,
  thread: Flag.String("thread").pipe(Flag.withSchema(ThreadId), Flag.optional),
}).pipe(
  Command.withDescription(
    "Mint a fresh single-use launch URL for the running Hobotnica server and open it in your browser.",
  ),
  Command.withHandler(({ baseDir, devUrl, print, thread }) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir, devUrl }, logLevel, {
        quietLogs: print,
      });
      const minimumLogLevel = print ? "Error" : config.logLevel;

      return yield* Effect.gen(function* () {
        const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
        if (Option.isNone(runtimeState)) {
          return yield* new OpenServerNotRunningError({ baseDir: config.baseDir });
        }

        const origin = runtimeState.value.origin;
        const client = yield* serverClient(runtimeState.value, config.serverRuntimeStatePath);
        const result = yield* client.auth
          .createLaunchNonce({ headers: {} })
          .pipe(Effect.mapError((cause) => new OpenLaunchNonceError({ origin, cause })));
        const url = new URL(result.launchUrl);
        if (Option.isSome(thread)) {
          const fragment = new URLSearchParams(url.hash.slice(1));
          fragment.set("thread", thread.value);
          url.hash = fragment.toString();
        }
        const launchUrl = url.href;

        if (print) {
          yield* Console.log(launchUrl);
          return;
        }

        const existingLauncher = yield* Effect.serviceOption(ExternalLauncher.ExternalLauncher);
        const launchBrowser = Option.isSome(existingLauncher)
          ? existingLauncher.value.launchBrowser(launchUrl)
          : ExternalLauncher.ExternalLauncher.pipe(
              Effect.flatMap((launcher) => launcher.launchBrowser(launchUrl)),
              Effect.provide(
                ExternalLauncher.layer.pipe(Layer.provide(ServerConfig.layer(config))),
              ),
            );
        yield* launchBrowser.pipe(Effect.withTracerEnabled(false), Effect.ignore);
        yield* Console.log(`Launch URL: ${launchUrl}`);
      }).pipe(
        Effect.scoped,
        Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layer(config)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
          ),
        ),
      );
    }),
  ),
);
