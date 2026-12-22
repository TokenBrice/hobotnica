import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";
import { makeIsServerInternalPath } from "./serverInternalPaths.ts";

const layerTest = configTest("hobotnica-internal-paths-").pipe(
  Layer.provideMerge(layerNodePlatform),
);

it.effect("covers server state wherever it sits, also through a symlink", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir, stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
    const isInternal = yield* makeIsServerInternalPath;
    const internal = [
      ...[
        "settings.json",
        "sessions.json",
        "owner-token.bin",
        "local-control.sock",
        "server-runtime.json",
        "environment-id",
        "statev2.sqlite",
        "statev2.sqlite-wal",
        "statev2.sqlite-shm",
        "server-owner.sqlite",
        "server-browser/profiles/default/Cookies",
        "providers/antigravity/key/antigravity-acp/acp_token.json",
        "providers/antigravity/key/antigravity-acp/antigravity-oauth-token",
        "providers/antigravity/key/antigravity-acp/settings.json",
        "providers/antigravity/key/antigravity-acp/conversations/s.db",
        "providers/antigravity/key/antigravity-acp/brain/s/.system_generated/logs/transcript.jsonl",
        "providers/antigravity/key/config/mcp_config.json",
        "providers/codex/work/shadow/auth.json",
        "providers/codex/brain/antigravity-acp/brain/s/auth.json",
        "providers/deepseek/key/llm-deepseek/credentials.json",
        "providers/grok/key/auth.json",
      ].map((name) => path.join(stateDir, name)),
      path.join(secretsDir, "owner-token.bin"),
      path.join(baseDir, "backups/one/userdata/settings.json"),
      path.join(baseDir, "desktop-webview/cookies.sqlite"),
    ];
    for (const file of internal) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, "state");
      expect(yield* isInternal(file), file).toBe(true);
      const alias = path.join(baseDir, "alias");
      yield* fs.symlink(file, alias);
      expect(yield* isInternal(alias), `alias of ${file}`).toBe(true);
      yield* fs.remove(alias);
    }
    // A link out of the readable folder does not carry its exemption along.
    const token = path.join(stateDir, "providers/antigravity/key/antigravity-acp/acp_token.json");
    const planted = path.join(path.dirname(token), "brain/s/plan.png");
    yield* fs.symlink(token, planted);
    expect(yield* isInternal(planted)).toBe(true);
    // Not written yet, so there is no real path to resolve.
    expect(yield* isInternal(path.join(stateDir, "later.json"))).toBe(true);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves files made for people and agents readable", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const isInternal = yield* makeIsServerInternalPath;
    for (const file of [
      path.join(config.attachmentsDir, "photo.png"),
      path.join(config.browserArtifactsDir, "t-1/shot.png"),
      path.join(config.stateDir, "server-browser/downloads/tab/report.pdf"),
      path.join(config.stateDir, "providers/antigravity/key/antigravity-acp/brain/s/plan.png"),
      path.join(config.worktreesDir, "child/settings.json"),
    ]) {
      expect(yield* isInternal(file), file).toBe(false);
    }
  }).pipe(Effect.provide(layerTest)),
);
