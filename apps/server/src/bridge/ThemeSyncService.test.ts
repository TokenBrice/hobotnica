import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { ServerSettings } from "@hobotnica/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import { make, mapCaelestiaScheme, meetsWcagAa } from "./ThemeSyncService.ts";

const scheme = (surface = "121019", mode = "dark", extraColours = {}) =>
  JSON.stringify({
    name: "fixture",
    mode,
    colours: {
      surface,
      onSurface: "#F2EFF8",
      primary: "CBBBFA",
      onPrimary: "#22163D",
      ...extraColours,
    },
  });

it("normalizes Caelestia colors and requires AA contrast for text and controls", () => {
  expect(meetsWcagAa("ffffff", "#767676", 4.5)).toBe(true);
  expect(meetsWcagAa("ffffff", "#777777", 4.5)).toBe(false);
  expect(meetsWcagAa("ffffff", "#949494", 3)).toBe(true);
  expect(meetsWcagAa("ffffff", "#959595", 3)).toBe(false);
  expect(meetsWcagAa("var(--foo)", "#ffffff", 3)).toBe(false);
  expect(mapCaelestiaScheme(scheme("121019", "dark", { success: "5cd99f" }))).toMatchObject({
    active: "caelestia",
    tokens: {
      "--surface-canvas": "#121019",
      "--ink-primary": "#f2eff8",
      "--provider-grok": "#5cd99f",
      "--provider-deepseek": "#cbbbfa",
      "--accent-primary": "#cbbbfa",
    },
    htmlRenderTheme: { "--background": "#121019", "--foreground": "#f2eff8" },
  });
  expect(mapCaelestiaScheme(scheme("121019", "light"))).toEqual({
    active: "nightrunner",
    fallbackReason: "unsupported_mode",
  });
  expect(mapCaelestiaScheme(scheme("575757"))).toEqual({
    active: "nightrunner",
    fallbackReason: "insufficient_contrast",
  });
  expect(mapCaelestiaScheme(scheme("url()"))).toEqual({
    active: "nightrunner",
    fallbackReason: "invalid_palette",
  });
});

it("falls back when the input badge text fails AA over its tint", () => {
  expect(meetsWcagAa("#808080", "#121019", 4.5)).toBe(true);
  expect(meetsWcagAa("#808080", "#27262d", 4.5)).toBe(false);
  expect(
    mapCaelestiaScheme(
      scheme("#121019", "dark", { surfaceContainerLow: "#1a1821", secondary: "#808080" }),
    ),
  ).toEqual({
    active: "nightrunner",
    fallbackReason: "insufficient_contrast",
  });
});

it("keeps Caelestia dual-tone accents, a recessed code surface, and three distinct ink steps", () => {
  const mapped = mapCaelestiaScheme(scheme("121019", "dark", { secondary: "c5c4e0" }));
  if (mapped.active !== "caelestia") throw new Error(`expected caelestia, got ${mapped.active}`);
  const { tokens } = mapped;
  expect(tokens["--accent-brand"]).toBe("#c5c4e0");
  expect(tokens["--accent-primary"]).toBe("#cbbbfa");
  const lum = (color: string | undefined) =>
    [1, 3, 5].reduce((sum, at) => sum + Number.parseInt(color!.slice(at, at + 2), 16), 0);
  expect(lum(tokens["--surface-code"])).toBeLessThan(lum(tokens["--surface-panel"]));
  expect(mapped.htmlRenderTheme["--code-background"]).toBe(tokens["--surface-code"]);
  const inkSteps = ["--ink-primary", "--ink-secondary", "--ink-muted", "--ink-faint"].map((key) =>
    lum(tokens[key]),
  );
  expect(new Set(inkSteps).size).toBe(4);
  expect(inkSteps).toEqual(inkSteps.toSorted((a, b) => b - a));
  for (const ink of ["--ink-primary", "--ink-secondary", "--ink-muted"]) {
    expect(meetsWcagAa(tokens[ink]!, tokens["--surface-code"]!, 4.5)).toBe(true);
  }
});

it("leaves prose ink to the shared cascade so main prose reads at full ink", () => {
  const mapped = mapCaelestiaScheme(scheme("121019", "dark", { secondary: "c5c4e0" }));
  if (mapped.active !== "caelestia") throw new Error(`expected caelestia, got ${mapped.active}`);
  const { tokens } = mapped;
  // `.cockpit-prose` reads `--prose-ink` before `--ink-prose`; a root override would mute it.
  expect(tokens).not.toHaveProperty("--prose-ink");
  expect(tokens["--ink-prose"]).toBe(tokens["--ink-primary"]);
  expect(tokens["--ink-prose"]).not.toBe(tokens["--ink-muted"]);
  expect(tokens["--ink-secondary"]).not.toBe(tokens["--ink-prose"]);
});

it("accepts standard Material 3 Caelestia dark schemes without an info role", () => {
  expect(
    mapCaelestiaScheme(
      JSON.stringify({
        name: "shadotheme",
        mode: "dark",
        colours: {
          surface: "131317",
          surfaceContainerLowest: "0e0e11",
          surfaceContainerLow: "1b1b1f",
          surfaceContainer: "1f1f23",
          surfaceContainerHigh: "2a292e",
          surfaceContainerHighest: "353438",
          onSurface: "e5e1e7",
          onSurfaceVariant: "c7c5d1",
          outline: "918f9a",
          primary: "bfc1ff",
          onPrimary: "282b60",
          secondary: "c5c4e0",
          tertiary: "f4b2e2",
          onTertiary: "4e1e45",
          error: "ffb4ab",
          onError: "690005",
          success: "B5CCBA",
          onSuccess: "213528",
        },
      }),
    ),
  ).toMatchObject({
    active: "caelestia",
    schemeName: "shadotheme",
    tokens: {
      "--surface-canvas": "#131317",
      "--surface-kbd": "#353438",
      "--accent-primary": "#bfc1ff",
      "--status-working": "#9bcaff",
    },
  });
});

it.effect(
  "reloads replaced schemes and directories, validates files, and persists a private background",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-theme-sync-" });
      const directory = path.join(root, "caelestia");
      const filename = path.join(directory, "scheme.json");
      const replacement = path.join(directory, "replacement");
      const background = path.join(root, "theme-bg");
      yield* fs.makeDirectory(directory);
      yield* fs.writeFileString(filename, scheme());
      const watcherReady = yield* Queue.sliding<void>(1);
      const changes = yield* Queue.sliding<void>(1);
      const theme = yield* make({ schemeDirectory: directory }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (watchedPath, options) =>
            fs
              .watch(watchedPath, {
                ...options,
                onReady: () => {
                  expect(watchedPath).toBe(directory);
                  options?.onReady?.();
                  Queue.offerUnsafe(watcherReady, undefined);
                },
              })
              .pipe(
                Stream.tap((event) =>
                  path.resolve(directory, event.path) === filename
                    ? Queue.offer(changes, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        }),
        Effect.provide(
          Layer.merge(
            Settings.layerTest({ themePreference: "caelestia" }),
            ServerConfig.layerTest(root, root),
          ),
        ),
      );
      yield* Queue.take(watcherReady);
      const active = yield* theme.changes.pipe(
        Stream.filter((state) => state.active === "caelestia"),
        Stream.runHead,
      );
      expect(Option.getOrUndefined(active)).toMatchObject({ active: "caelestia" });
      expect(yield* fs.readFileString(background)).toBe("#121019");
      expect((yield* fs.stat(background)).mode & 0o777).toBe(0o600);

      yield* fs.writeFileString(replacement, scheme("#14111A"));
      yield* fs.rename(replacement, filename);
      yield* Queue.take(changes);
      yield* TestClock.adjust("150 millis");
      const changed = yield* theme.changes.pipe(
        Stream.filter(
          (state) => state.active === "caelestia" && state.tokens["--surface-canvas"] === "#14111a",
        ),
        Stream.runHead,
      );
      expect(Option.isSome(changed)).toBe(true);
      expect(yield* fs.readFileString(background)).toBe("#14111a");

      const target = path.join(root, "valid.json");
      yield* fs.writeFileString(target, scheme());
      yield* fs.symlink(target, replacement);
      yield* fs.rename(replacement, filename);
      yield* Queue.take(changes);
      yield* TestClock.adjust("150 millis");
      const unsafe = yield* theme.changes.pipe(
        Stream.filter(
          (state) => state.active === "nightrunner" && state.fallbackReason === "unsafe",
        ),
        Stream.runHead,
      );
      expect(Option.isSome(unsafe)).toBe(true);
      expect(yield* fs.readFileString(background)).toBe("#060a14");

      yield* fs.writeFileString(replacement, " ".repeat(64 * 1024 + 1));
      yield* fs.rename(replacement, filename);
      yield* Queue.take(changes);
      yield* TestClock.adjust("150 millis");
      const oversized = yield* theme.changes.pipe(
        Stream.filter(
          (state) => state.active === "nightrunner" && state.fallbackReason === "too_large",
        ),
        Stream.runHead,
      );
      expect(Option.isSome(oversized)).toBe(true);
      expect(yield* fs.readFileString(background)).toBe("#060a14");

      const oldDirectory = path.join(root, "caelestia-old");
      const newDirectory = path.join(root, "caelestia-new");
      yield* fs.makeDirectory(newDirectory);
      yield* fs.writeFileString(path.join(newDirectory, "scheme.json"), scheme());
      yield* fs.rename(directory, oldDirectory);
      yield* fs.rename(newDirectory, directory);
      yield* theme.changes.pipe(
        Stream.filter((state) => state.active === "caelestia"),
        Stream.runHead,
      );

      yield* fs.writeFileString(replacement, scheme("#14111A"));
      yield* fs.rename(replacement, filename);
      yield* Queue.take(changes);
      yield* TestClock.adjust("150 millis");
      const afterReplacement = yield* theme.changes.pipe(
        Stream.filter(
          (state) => state.active === "caelestia" && state.tokens["--surface-canvas"] === "#14111a",
        ),
        Stream.runHead,
      );
      expect(Option.isSome(afterReplacement)).toBe(true);
      expect(yield* fs.exists(path.join(oldDirectory, "scheme.json"))).toBe(true);
      expect(yield* fs.readFileString(background)).toBe("#14111a");
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("writes the Nightrunner background by default and clears it for Obsidian", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-theme-sync-" });
    const background = path.join(root, "theme-bg");
    yield* Effect.gen(function* () {
      const base = yield* Settings.ServerSettingsService;
      const updates = yield* Queue.unbounded<ServerSettings>();
      yield* fs.writeFileString(background, "#123456");
      const theme = yield* make({ schemeDirectory: path.join(root, "caelestia") }).pipe(
        Effect.provideService(Settings.ServerSettingsService, {
          ...base,
          subscribeChanges: Effect.succeed(Stream.fromQueue(updates)),
        }),
      );
      yield* theme.changes.pipe(
        Stream.filter((state) => state.active === "obsidian"),
        Stream.runHead,
      );
      expect(yield* fs.exists(background)).toBe(false);

      yield* Queue.offer(updates, { ...(yield* base.getSettings), themePreference: "nightrunner" });
      const nightrunner = yield* theme.changes.pipe(
        Stream.filter((state) => state.active === "nightrunner"),
        Stream.runHead,
      );
      expect(Option.getOrUndefined(nightrunner)).toEqual({ active: "nightrunner" });
      expect(yield* fs.readFileString(background)).toBe("#060a14");
      expect((yield* fs.stat(background)).mode & 0o777).toBe(0o600);
    }).pipe(
      Effect.provide(
        Layer.merge(
          Settings.layerTest({ themePreference: "obsidian" }),
          ServerConfig.layerTest(root, root),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
