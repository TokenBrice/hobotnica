import type { ServerThemeState } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import { readOwnedFile, writePrivateFileAtomically } from "../security/privateFile.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { watchDirectoryPath } from "../watchDirectoryReplacements.ts";
import { sanitizeExternalText } from "./externalText.ts";

const SCHEME_MAX_BYTES = 64 * 1024;
const NIGHTRUNNER: ServerThemeState = { active: "nightrunner" };
const OBSIDIAN: ServerThemeState = { active: "obsidian" };
// Matches the cockpit's Nightrunner `--surface-canvas` so the desktop shell paints it before load.
const NIGHTRUNNER_BACKGROUND = "#060a14";
const HEX = /^#?[0-9a-f]{6}$/i;

function hex(value: unknown): string | undefined {
  return typeof value === "string" && HEX.test(value)
    ? `#${value.slice(-6).toLowerCase()}`
    : undefined;
}

function rgb(color: string) {
  return [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16));
}

function luminance(color: string) {
  const [r = 0, g = 0, b = 0] = rgb(color).map((byte) => {
    const channel = byte / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function meetsWcagAa(foreground: string, background: string, threshold: 3 | 4.5) {
  const fg = hex(foreground);
  const bg = hex(background);
  if (fg === undefined || bg === undefined) return false;
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= threshold;
}

function alpha(color: string, opacity: number) {
  return `rgba(${rgb(color).join(", ")}, ${opacity})`;
}

function mix(foreground: string, background: string, opacity: number) {
  const base = rgb(background);
  return `#${rgb(foreground)
    .map((value, i) =>
      Math.round(value * opacity + (base[i] ?? 0) * (1 - opacity))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const decodeScheme = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      mode: Schema.String,
      colours: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

type MappedTheme = Omit<Extract<ServerThemeState, { active: "caelestia" }>, "updatedAt">;
type FallbackTheme = Extract<ServerThemeState, { active: "nightrunner" }>;
type PaletteResult =
  | MappedTheme
  | FallbackTheme
  | Extract<ServerThemeState, { active: "obsidian" }>;

const fallback = (fallbackReason: string): FallbackTheme => ({
  active: "nightrunner",
  fallbackReason,
});

export function mapCaelestiaScheme(body: string): PaletteResult {
  const decoded = decodeScheme(body);
  if (decoded._tag === "None") return fallback("invalid_scheme");
  const { name, mode, colours } = decoded.value;
  if (mode !== "dark") return fallback("unsupported_mode");

  const canvas = hex(colours.surface);
  const ink = hex(colours.onSurface);
  const primary = hex(colours.primary);
  const onPrimary = hex(colours.onPrimary);
  if (
    canvas === undefined ||
    ink === undefined ||
    primary === undefined ||
    onPrimary === undefined ||
    luminance(canvas) >= 0.18 ||
    luminance(ink) <= luminance(canvas)
  ) {
    return fallback("invalid_palette");
  }
  if (!Object.values(colours).every((value) => hex(value) !== undefined)) {
    return fallback("invalid_palette");
  }
  const paletteColor = (key: string, fallback: string) => hex(colours[key]) ?? fallback;
  const rail = paletteColor("surfaceContainerLowest", mix("#000000", canvas, 0.15));
  const panel = paletteColor("surfaceContainerLow", mix(ink, canvas, 0.035));
  const popover = paletteColor("surfaceContainer", mix(ink, canvas, 0.055));
  const elevated = paletteColor("surfaceContainerHigh", mix(ink, canvas, 0.08));
  const kbd = paletteColor("surfaceContainerHighest", mix(ink, canvas, 0.105));
  const muted = paletteColor("onSurfaceVariant", mix(ink, canvas, 0.8));
  // Three distinct ink steps: secondary sits between ink and muted, faint recedes toward canvas.
  const inkSecondary = mix(ink, muted, 0.5);
  const inkFaint = mix(muted, canvas, 0.72);
  const outline = paletteColor("outline", muted);
  const secondary = paletteColor("secondary", "#a4aaf0");
  const tertiary = paletteColor("tertiary", "#ebb353");
  const danger = paletteColor("error", "#ff9393");
  const onDanger = paletteColor("onError", canvas);
  const success = paletteColor("success", "#4cc98f");
  const onSuccess = paletteColor("onSuccess", canvas);
  const onTertiary = paletteColor("onTertiary", canvas);
  const info = paletteColor("info", "#9bcaff");
  const onInfo = paletteColor("onInfo", canvas);
  const stop = "#c53036";
  const stopHover = "#d9353b"; // The solid stop badge uses brightness(1.1) on hover.
  const hover = mix("#ffffff", primary, 0.15);
  const accentSurface = mix(primary, canvas, 0.1);
  const destructiveSurface = mix(danger, canvas, 0.1);
  const warningSurface = mix(tertiary, canvas, 0.1);
  const railHover = mix(ink, rail, 0.048);
  const railActive = mix(ink, rail, 0.085);
  const codeSurface = mix("#000000", panel, 0.22);

  const containerSurfaces = [rail, canvas, panel, popover, elevated, railHover, railActive];
  const baseSurfaces = [...containerSurfaces, kbd];
  const statusTints = [
    [info, 0.13],
    [success, 0.13],
    [tertiary, 0.13],
    [secondary, 0.13],
    [danger, 0.13],
    [primary, 0.15],
    [info, 0.2],
    [tertiary, 0.2],
    [danger, 0.2],
  ] as const;
  const overlaySurfaces = containerSurfaces.flatMap((surface) => [
    mix(ink, surface, 0.085),
    mix(success, surface, 0.1),
    mix(danger, surface, 0.1),
    ...statusTints.map(([color, opacity]) => mix(color, surface, opacity)),
  ]);
  const bodyPairs = [
    ...baseSurfaces.concat(overlaySurfaces).flatMap((surface) => [
      [ink, surface],
      [muted, surface],
    ]),
    ...baseSurfaces.map((surface) => [inkSecondary, surface]),
    [ink, codeSurface],
    [inkSecondary, codeSurface],
    [muted, codeSurface],
    ...containerSurfaces.flatMap((surface) => [
      ...[primary, secondary, tertiary, danger, success, info].flatMap((color) => [
        [color, surface],
        [color, mix(ink, surface, 0.085)],
      ]),
      ...statusTints.map(([color, opacity]) => [color, mix(color, surface, opacity)]),
    ]),
    [onPrimary, primary],
    [onPrimary, hover],
    [onDanger, danger],
    [onTertiary, tertiary],
    [onSuccess, success],
    [onInfo, info],
    [primary, accentSurface],
    [danger, destructiveSurface],
    [tertiary, warningSurface],
    ["#ffffff", stop],
    ["#ffffff", stopHover],
  ] as const;
  const controlPairs = [
    ...baseSurfaces.map((surface) => [outline, surface]),
    ...containerSurfaces.map((surface) => [inkFaint, surface]),
    [stop, rail],
    [stop, panel],
  ] as const;
  const passes = (pairs: ReadonlyArray<ReadonlyArray<string>>, threshold: 3 | 4.5) =>
    pairs.every(
      ([fg, bg]) => fg !== undefined && bg !== undefined && meetsWcagAa(fg, bg, threshold),
    );
  if (!passes(bodyPairs, 4.5) || !passes(controlPairs, 3)) {
    return fallback("insufficient_contrast");
  }

  const tokens = {
    "--surface-rail": rail,
    "--surface-canvas": canvas,
    "--surface-panel": panel,
    "--surface-popover": popover,
    "--surface-elevated": elevated,
    "--surface-message": panel,
    "--surface-code": codeSurface,
    "--surface-subtle": alpha(ink, 0.035),
    "--surface-hover": alpha(ink, 0.048),
    "--surface-active": alpha(ink, 0.085),
    "--surface-rail-hover": railHover,
    "--surface-rail-active": railActive,
    "--surface-chip": alpha(ink, 0.06),
    "--surface-kbd": kbd,
    "--surface-scrim": alpha("#000000", 0.72),
    "--hairline-subtle": alpha(ink, 0.065),
    "--hairline-composer": outline,
    "--hairline-strong": outline,
    "--hairline-focus": primary,
    "--ink-primary": ink,
    "--ink-prose": ink,
    "--ink-secondary": inkSecondary,
    "--ink-muted": muted,
    "--ink-faint": inkFaint,
    "--ink-link-underline": outline,
    "--accent-brand": secondary,
    "--accent-primary": primary,
    "--accent-primary-hover": hover,
    "--accent-primary-foreground": onPrimary,
    "--ring-focus": primary,
    "--status-working": info,
    "--status-working-surface": alpha(info, 0.13),
    "--status-success": success,
    "--status-success-surface": alpha(success, 0.13),
    "--status-success-foreground": onSuccess,
    "--status-needs-you": tertiary,
    "--status-needs-you-surface": alpha(tertiary, 0.13),
    "--status-needs-you-foreground": onTertiary,
    "--status-input": secondary,
    "--status-input-surface": alpha(secondary, 0.13),
    "--status-failed": danger,
    "--status-failed-solid": stop,
    "--status-failed-surface": alpha(danger, 0.13),
    "--status-merged": primary,
    "--provider-codex": ink,
    "--provider-claude": tertiary,
    "--provider-gemini": secondary,
    "--provider-glm": info,
    "--provider-grok": success,
    "--provider-deepseek": primary,
    "--surface-diff-add": alpha(success, 0.1),
    "--surface-diff-del": alpha(danger, 0.1),
    "--surface-diff-hunk": alpha(ink, 0.035),
    "--prose-ink": muted,
  };
  const htmlRenderTheme = {
    "--background": canvas,
    "--foreground": ink,
    "--muted": panel,
    "--muted-foreground": muted,
    "--card": panel,
    "--card-foreground": ink,
    "--popover": popover,
    "--popover-foreground": ink,
    "--secondary": elevated,
    "--secondary-foreground": ink,
    "--border": outline,
    "--input": outline,
    "--ring": primary,
    "--primary": primary,
    "--primary-foreground": onPrimary,
    "--accent": primary,
    "--accent-foreground": onPrimary,
    "--accent-surface": accentSurface,
    "--accent-surface-foreground": primary,
    "--destructive": danger,
    "--destructive-foreground": onDanger,
    "--destructive-surface": destructiveSurface,
    "--destructive-surface-foreground": danger,
    "--warning": tertiary,
    "--warning-foreground": onTertiary,
    "--warning-surface": warningSurface,
    "--warning-surface-foreground": tertiary,
    "--success": success,
    "--success-foreground": onSuccess,
    "--info": info,
    "--info-foreground": onInfo,
    "--code-background": codeSurface,
    "--code-foreground": ink,
    "--chart-1": primary,
    "--chart-2": success,
    "--chart-3": info,
    "--chart-4": tertiary,
    "--chart-5": secondary,
    "--chart-6": danger,
  };
  const schemeName = name === undefined ? "" : sanitizeExternalText(name, 64).trim();
  return {
    active: "caelestia",
    mode,
    tokens,
    htmlRenderTheme,
    ...(schemeName ? { schemeName } : {}),
  };
}

export class ThemeSyncService extends Context.Service<
  ThemeSyncService,
  {
    readonly snapshot: Effect.Effect<ServerThemeState>;
    readonly changes: Stream.Stream<ServerThemeState>;
  }
>()("hobotnica/bridge/ThemeSyncService") {}

export const make = Effect.fn("ThemeSyncService.make")(function* (options?: {
  readonly schemeDirectory?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const uid = yield* HostProcess.UserId;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const directory =
    options?.schemeDirectory ??
    path.join(
      env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)
        ? env.XDG_STATE_HOME
        : path.join(home, ".local/state"),
      "caelestia",
    );
  const filename = path.join(directory, "scheme.json");
  const backgroundPath = path.join(config.baseDir, "theme-bg");
  const state = yield* SubscriptionRef.make<ServerThemeState>(NIGHTRUNNER);
  const clearBackground = fs
    .remove(backgroundPath, { force: true })
    .pipe(Effect.ignore({ log: true }));
  const persistBackground = (color: string) =>
    writePrivateFileAtomically(backgroundPath, color).pipe(
      Effect.as(true),
      Effect.catch(() => clearBackground.pipe(Effect.as(false))),
    );

  const reload = Effect.fn("ThemeSyncService.reload")(function* () {
    if (uid === undefined) return fallback("unsupported_platform");
    return yield* readOwnedFile(filename, uid, SCHEME_MAX_BYTES).pipe(
      Effect.map(mapCaelestiaScheme),
      Effect.catchTags({
        PrivateFileError: ({ reason }) => Effect.succeed(fallback(reason)),
      }),
    );
  });

  const watchScheme = Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      return Stream.merge(
        Stream.fromEffect(Deferred.await(ready)),
        fs.watch(directory, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) }).pipe(
          Stream.filter((event) => path.resolve(directory, event.path) === filename),
          Stream.as(undefined),
          Stream.debounce("150 millis"),
        ),
      ).pipe(Stream.catch(() => Stream.succeed(undefined)));
    }),
  );
  const watch = watchDirectoryPath(directory, watchScheme, Effect.succeed(false));

  const apply = Effect.fn("ThemeSyncService.apply")(function* (theme: PaletteResult) {
    if (theme.active === "obsidian") {
      yield* clearBackground;
      yield* SubscriptionRef.set(state, theme);
      return;
    }
    if (theme.active === "nightrunner") {
      // A failed write only costs the desktop its pre-paint color; the cockpit theme is unchanged.
      yield* persistBackground(NIGHTRUNNER_BACKGROUND);
      yield* SubscriptionRef.set(state, theme);
      return;
    }
    if (!(yield* persistBackground(theme.tokens["--surface-canvas"]!))) {
      yield* SubscriptionRef.set(state, fallback("write_failed"));
      return;
    }
    yield* SubscriptionRef.set(state, {
      ...theme,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    });
  });

  yield* forkParked(
    Effect.gen(function* () {
      const changes = yield* settings.subscribeChanges;
      const initial = yield* settings.getSettings;
      yield* Stream.concat(Stream.succeed(initial), changes).pipe(
        Stream.map((value) => value.themePreference),
        Stream.changes,
        Stream.switchMap((preference) =>
          preference === "caelestia"
            ? watch.pipe(Stream.mapEffect(reload))
            : Stream.succeed(preference === "obsidian" ? OBSIDIAN : NIGHTRUNNER),
        ),
        Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        Stream.runForEach(apply),
      );
    }).pipe(Effect.scoped, Effect.ignore({ log: true })),
  );

  return ThemeSyncService.of({
    snapshot: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
  });
});

export const layer = Layer.effect(ThemeSyncService, make());
