// @effect-diagnostics-next-line nodeBuiltinImport:off -- The broker requires raw HMAC-SHA256 and constant-time proof comparison.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import {
  linkOriginIsFenced,
  type IntegrationsFollowThreadResult,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { readOwnedFile } from "../security/privateFile.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClaudeVilleBridge from "./ClaudeVilleBridge.ts";

type FollowResult = typeof IntegrationsFollowThreadResult.Type;

export class IntegrationFollow extends Context.Service<
  IntegrationFollow,
  { readonly followThread: (threadId: ThreadId) => Effect.Effect<FollowResult> }
>()("hobotnica/bridge/IntegrationFollow") {}

const decodeDescriptor = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(2),
      port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
      token: Schema.NonEmptyString,
      pid: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
      product: Schema.Literal("githobotnica"),
      capabilities: Schema.Array(Schema.Unknown),
    }),
  ),
);

const notifyGitHobotnica = Effect.fn("IntegrationFollow.notifyGitHobotnica")(function* (
  checkout: string,
  branch: string | null,
  threadId: ThreadId,
  stateDir: string,
) {
  const env = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  const stateHome = env.GITCOMET_PROFILE_ROOT?.trim()
    ? `${env.GITCOMET_PROFILE_ROOT}/state`
    : env.XDG_STATE_HOME?.trim()
      ? env.XDG_STATE_HOME
      : env.HOME?.trim()
        ? `${env.HOME}/.local/state`
        : undefined;
  const descriptorPath =
    env.GITCOMET_BROWSER_INSTANCE_FILE ||
    (stateHome === undefined ? undefined : `${stateHome}/githobotnica/browser-instance.json`);
  if (uid === undefined || descriptorPath === undefined) return "unreachable" as const;
  const decoded = yield* readOwnedFile(descriptorPath, uid, 64 * 1024).pipe(
    Effect.map(decodeDescriptor),
    Effect.orElseSucceed(Option.none),
  );
  if (Option.isNone(decoded) || !decoded.value.capabilities.includes("no_focus"))
    return "unreachable" as const;
  const { port, token, product } = decoded.value;

  return yield* Effect.callback<FollowResult["gitHobotnica"]>((resume) => {
    const challenge = Buffer.from(NodeCrypto.randomUUID().replaceAll("-", ""), "hex");
    const expected = NodeCrypto.createHmac("sha256", token)
      .update("browser-instance-server-v2")
      .update(challenge)
      .digest();
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
    const finish = (result: FollowResult["gitHobotnica"]) => {
      resume(Effect.succeed(result));
      socket.destroy();
    };
    const proof = Buffer.alloc(expected.length);
    let received = 0;
    let ack = "";
    socket.on("error", () => finish("unreachable"));
    socket.on("close", () =>
      finish(received === proof.length && !"ok\n".startsWith(ack) ? "rejected" : "unreachable"),
    );
    socket.setTimeout(250, () => finish("unreachable"));
    socket.on("connect", () => {
      socket.setTimeout(1000);
      socket.write(challenge);
    });
    socket.on("data", (chunk: Buffer) => {
      if (received < proof.length) {
        if (received + chunk.length > proof.length) return finish("rejected");
        received += chunk.copy(proof, received);
        if (received < proof.length) return;
        if (!NodeCrypto.timingSafeEqual(proof, expected)) return finish("rejected");

        const wire = {
          version: 2,
          token,
          product,
          path: { encoding: "unix_bytes", value: [...Buffer.from(checkout)] },
          target: "existing_window",
          ...(branch === null ? {} : { branch }),
          thread_id: threadId,
          hobotnica_state_dir: stateDir,
          no_focus: true,
        };
        socket.write(`${JSON.stringify(wire)}\n`);
        return;
      }
      ack += chunk.toString("latin1", 0, "rejected\n".length - ack.length);
      const newline = ack.indexOf("\n");
      if (newline >= 0) finish(ack.slice(0, newline + 1) === "ok\n" ? "followed" : "rejected");
      else if (ack.length >= "rejected\n".length) finish("rejected");
    });
    return Effect.sync(() => socket.destroy());
  }).pipe(
    Effect.timeoutOrElse({
      duration: "1250 millis",
      orElse: () => Effect.succeed("unreachable" as const),
    }),
  );
});

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const bridge = yield* ClaudeVilleBridge.ClaudeVilleBridge;
  const platform = yield* HostProcess.Platform;
  const projects = yield* ProjectService.ProjectService;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const followRepository = Effect.fn("IntegrationFollow.followRepository")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if (platform !== "linux") return "rejected" as const;
    const checkout =
      thread.worktreePath ??
      (yield* projects.getShell(thread.projectId).pipe(Effect.orElseSucceed(Option.none)))
        .valueOrUndefined?.workspaceRoot;
    if (checkout === undefined) return "rejected" as const;
    return yield* notifyGitHobotnica(checkout, thread.branch, thread.id, stateDir);
  });

  const followThread = Effect.fn("IntegrationFollow.followThread")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<FollowResult> {
    const preferences = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(preferences))
      return { claudeVille: "unreachable", gitHobotnica: "unreachable" };
    const claudeFollow = preferences.value.claudeVilleFollowThread;
    const gitFollow = preferences.value.gitHobotnicaFollowRepo;
    if (!claudeFollow && !gitFollow) return { claudeVille: "disabled", gitHobotnica: "disabled" };

    const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
    if (
      thread === null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin))
    ) {
      return {
        claudeVille: claudeFollow ? "rejected" : "disabled",
        gitHobotnica: gitFollow ? "rejected" : "disabled",
      };
    }
    const [claudeVille, gitHobotnica] = yield* Effect.all(
      [
        claudeFollow
          ? bridge.focus({ threadId, mode: "follow" }).pipe(Effect.map((result) => result.status))
          : Effect.succeed("disabled" as const),
        gitFollow ? followRepository(thread) : Effect.succeed("disabled" as const),
      ],
      { concurrency: "unbounded" },
    );
    return { claudeVille, gitHobotnica };
  });

  return IntegrationFollow.of({ followThread });
});

export const layer = Layer.effect(IntegrationFollow, make);
