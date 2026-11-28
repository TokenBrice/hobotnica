import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        file: Schema.String,
        css: Schema.optional(Schema.Array(Schema.String)),
        assets: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
);

export const syncClientDistAdditive = Effect.fn("syncClientDistAdditive")(function* (
  source: string,
  target: string,
  options: { readonly nowMs?: number; readonly retentionMs?: number } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(target);
  yield* fs.makeDirectory(parent, { recursive: true });
  const staging = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".client-" });
  const stagedClient = path.join(staging, "client");
  yield* fs.copy(source, stagedClient);

  if (!(yield* fs.exists(target))) {
    yield* fs.rename(stagedClient, target);
    return;
  }

  const index = "index.html";
  const manifest = path.join(".vite", "manifest.json");
  const entries = yield* fs.readDirectory(stagedClient, { recursive: true });
  const currentEntries = new Set(entries);
  const assets = path.join(target, "assets");
  const expiredAssets: string[] = [];
  const retentionMs = options.retentionMs ?? 24 * 60 * 60 * 1_000;
  if (yield* fs.exists(assets)) {
    const previousManifestPath = path.join(target, manifest);
    const previousManifest =
      retentionMs > 0 && (yield* fs.exists(previousManifestPath))
        ? Option.getOrUndefined(decodeManifest(yield* fs.readFileString(previousManifestPath)))
        : undefined;
    const previouslyLive = new Set(
      Object.values(previousManifest ?? {}).flatMap(({ file, css = [], assets = [] }) =>
        [file, ...css, ...assets].flatMap((entry) => [
          path.normalize(entry),
          path.normalize(`${entry}.map`),
        ]),
      ),
    );
    const nowMs = options.nowMs ?? (yield* Clock.currentTimeMillis);
    const retiredAtSeconds = nowMs / 1_000;
    const cutoff = nowMs - retentionMs;
    for (const entry of yield* fs.readDirectory(assets, { recursive: true })) {
      const relative = path.join("assets", entry);
      if (currentEntries.has(relative)) continue;
      const asset = path.join(target, relative);
      const info = yield* fs.stat(asset);
      if (info.type !== "File") continue;
      if (retentionMs <= 0) {
        expiredAssets.push(asset);
      } else if (previousManifest === undefined || previouslyLive.has(relative)) {
        // A legacy build without a manifest gets one full retention window on upgrade.
        yield* fs.utimes(asset, retiredAtSeconds, retiredAtSeconds);
      } else if (Option.isSome(info.mtime) && info.mtime.value.getTime() < cutoff) {
        expiredAssets.push(asset);
      }
    }
  }

  // Publish entrypoints after the files they reference. Each rename is on the same filesystem.
  for (const entry of [
    ...entries.filter((entry) => entry !== index && entry !== manifest),
    ...[index, manifest].filter((entry) => currentEntries.has(entry)),
  ]) {
    const from = path.join(stagedClient, entry);
    const to = path.join(target, entry);
    if ((yield* fs.stat(from)).type === "Directory") {
      yield* fs.makeDirectory(to, { recursive: true });
    } else {
      yield* fs.makeDirectory(path.dirname(to), { recursive: true });
      yield* fs.rename(from, to);
    }
  }

  for (const asset of expiredAssets) {
    yield* fs.remove(asset, { force: true });
  }
}, Effect.scoped);
