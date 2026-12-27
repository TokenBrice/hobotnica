import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export const ANTI_PHONE_HOME_CHROMIUM_ARGS = [
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--no-pings",
  "--disable-domain-reliability",
  "--metrics-recording-only",
  "--disable-default-apps",
  "--no-first-run",
  "--disable-client-side-phishing-detection",
  "--disable-breakpad",
] as const;

export const antiPhoneHomeChromiumOptions = (defaults: ReadonlyArray<string>) => {
  // Chromium keeps only the last --disable-features. Playwright filters exact matches
  // from both its defaults and our args, so leave an already complete switch in place.
  const prefix = "--disable-features=";
  const disabled = defaults.filter((arg) => arg.startsWith(prefix));
  const features = new Set([
    ...disabled.flatMap((arg) => arg.slice(prefix.length).split(",")),
    "OptimizationHints",
    "MediaRouter",
    "Translate",
  ]);
  const merged = prefix + [...features].join(",");
  return {
    args: [...ANTI_PHONE_HOME_CHROMIUM_ARGS, ...(disabled.includes(merged) ? [] : [merged])],
    ignoreDefaultArgs: disabled.filter((arg) => arg !== merged),
  };
};

export const SYSTEM_BROWSER_CANDIDATES: ReadonlyArray<string> = [
  "/usr/bin/chromium",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
];

const chromePlatform = (platform: NodeJS.Platform, arch: NodeJS.Architecture) => {
  switch (platform) {
    case "linux":
      return arch === "x64" ? "linux64" : arch === "arm64" ? "linux-arm64" : null;
    case "darwin":
      return arch === "arm64" ? "mac-arm64" : arch === "x64" ? "mac-x64" : null;
    case "win32":
      // There is no Windows arm64 build; Windows on Arm runs the x64 one under emulation.
      return arch === "ia32" ? "win32" : arch === "x64" || arch === "arm64" ? "win64" : null;
    default:
      return null;
  }
};

export class PreviewBrowserInstallError extends Schema.TaggedError<PreviewBrowserInstallError>()(
  "PreviewBrowserInstallError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Hobotnica could not locate a local headless browser: ${this.detail}`;
  }
}

export class PreviewBrowser extends Context.Service<
  PreviewBrowser,
  {
    readonly executable: Effect.Effect<string, PreviewBrowserInstallError>;
    readonly installed: Effect.Effect<Option.Option<string>>;
  }
>()("hobotnica/preview/PreviewBrowser") {}

export interface PreviewBrowserOptions {
  readonly baseDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly systemCandidates?: ReadonlyArray<string>;
}

export const makePreviewBrowser = Effect.fn("PreviewBrowser.make")(function* (
  options: PreviewBrowserOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const hostEnvironment = yield* HostProcess.Environment;
  const executableName =
    platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  const systemCandidates = options.systemCandidates ?? SYSTEM_BROWSER_CANDIDATES;
  const platformKey = chromePlatform(platform, arch) ?? `${platform}-${arch}`;

  const isExecutableFile = (candidate: string) =>
    fs.stat(candidate).pipe(
      Effect.map(
        (info) => info.type === "File" && (platform === "win32" || (info.mode & 0o111) !== 0),
      ),
      Effect.orElseSucceed(() => false),
    );

  const findManagedBrowser = Effect.gen(function* () {
    const directCandidate = path.join(options.baseDir, "browser", executableName);
    if (yield* isExecutableFile(directCandidate)) {
      return Option.some(directCandidate);
    }
    const toolsRoot = path.join(options.baseDir, "tools", "chrome-headless-shell", platformKey);
    const versions = yield* fs
      .readDirectory(toolsRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const sortedVersions = versions
      .filter((entry) => !entry.startsWith("."))
      .toSorted((left, right) => right.localeCompare(left, "en", { numeric: true }));
    for (const version of sortedVersions) {
      const candidate = path.join(toolsRoot, version, executableName);
      if (yield* isExecutableFile(candidate)) {
        return Option.some(candidate);
      }
    }
    return Option.none<string>();
  });

  const executable = Effect.gen(function* () {
    const env = options.env ?? hostEnvironment;
    const override = env.HOBOTNICA_BROWSER_EXECUTABLE?.trim();
    if (override) {
      if (yield* isExecutableFile(override)) {
        return override;
      }
      return yield* new PreviewBrowserInstallError({
        detail: `HOBOTNICA_BROWSER_EXECUTABLE is set to "${override}", which does not exist or is not executable. Point it to a Chromium or Chrome binary, or unset it to use a system browser.`,
      });
    }

    for (const candidate of systemCandidates) {
      if (yield* isExecutableFile(candidate)) {
        return candidate;
      }
    }

    const managed = yield* findManagedBrowser;
    if (Option.isSome(managed)) {
      return managed.value;
    }

    return yield* new PreviewBrowserInstallError({
      detail: `No local Chromium or Chrome executable was found. Install a system Chromium or Chrome binary (${systemCandidates.join(", ")}) or set HOBOTNICA_BROWSER_EXECUTABLE to its path. On Linux, run \`hobotnica browser setup\` afterward to configure the sandbox, shared libraries, and fonts.`,
    });
  }).pipe(Effect.withSpan("PreviewBrowser.executable"));

  const installed = executable.pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<string>()),
  );

  return PreviewBrowser.of({ executable, installed });
});

export const layer = Layer.effect(
  PreviewBrowser,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* makePreviewBrowser({ baseDir: config.baseDir });
  }),
);
