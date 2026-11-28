import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { assertNotStockT3Home, resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";
import { resolveRootCliCommand } from "./invocation.ts";

export class BrowserSetupStepError extends Schema.TaggedError<BrowserSetupStepError>()(
  "BrowserSetupStepError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Could not ${this.step}: ${this.detail}`;
  }
}

const runStep = Effect.fn("browserSetup.runStep")(function* (
  step: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(command, args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }),
    )
    .pipe(Effect.mapError((cause) => new BrowserSetupStepError({ step, detail: String(cause) })));
  if (exitCode !== 0) {
    return yield* new BrowserSetupStepError({ step, detail: `${command} exited with ${exitCode}` });
  }
});

/** Under sudo, an unspecified home uses the invoking user's ~/.local/share/hobotnica. */
const setupBaseDir = Effect.fn("browserSetup.baseDir")(function* (explicit: Option.Option<string>) {
  const env = yield* HostProcess.Environment;
  const raw = Option.getOrUndefined(explicit) ?? env.HOBOTNICA_HOME;
  const sudoHome =
    env.SUDO_USER === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const entry = yield* spawner
            .string(
              ChildProcess.make("getent", ["passwd", env.SUDO_USER!], {
                stdin: "ignore",
                stderr: "ignore",
              }),
            )
            .pipe(Effect.orElseSucceed(() => ""));
          return entry.trim().split(":")[5] || undefined;
        });

  if (raw !== undefined) {
    const resolved = yield* resolveBaseDir(raw);
    if (sudoHome !== undefined) {
      yield* assertNotStockT3Home(raw, { homeDir: sudoHome });
    }
    return resolved;
  }

  if (sudoHome !== undefined) {
    const path = yield* Path.Path;
    const candidate = path.join(sudoHome, ".local", "share", "hobotnica");
    yield* assertNotStockT3Home(candidate, { homeDir: sudoHome });
    return candidate;
  }

  return yield* resolveBaseDir(undefined);
});

const aptOffers = Effect.fn("browserSetup.aptOffers")(function* (name: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const policy = yield* spawner
    .string(ChildProcess.make("apt-cache", ["policy", name], { stdin: "ignore", stderr: "ignore" }))
    .pipe(Effect.orElseSucceed(() => ""));
  const candidate = /Candidate:\s*(\S+)/.exec(policy)?.[1];
  return candidate !== undefined && candidate !== "(none)";
});

const installedBrowser = Effect.fn("browserSetup.installedBrowser")(function* (
  baseDir: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const previewBrowser = yield* PreviewBrowser.makePreviewBrowser({ baseDir, env });
  return yield* previewBrowser.installed;
});

const missingBrowserInstructions = `No local Chromium or Chrome executable was found. Install a system Chromium or Chrome binary (${PreviewBrowser.SYSTEM_BROWSER_CANDIDATES.join(", ")}) or set HOBOTNICA_BROWSER_EXECUTABLE to its path, then run this again if it reports missing libraries.`;

/**
 * Chrome starts without fonts, but pages then render no text. Without
 * fontconfig there is no `fc-match` at all, which counts as no font.
 */
const fontAvailable = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const font = yield* spawner
    .string(
      ChildProcess.make("fc-match", ["--format=%{file}", "sans-serif"], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  return font.trim() !== "";
}).pipe(Effect.withSpan("browserSetup.fontAvailable"));

const FONT_PACKAGES = ["fontconfig", "fonts-liberation"];

const browserSetupCommand = Command.make("setup", { baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Set up this Linux host for Hobotnica's headless browser: allow Chrome's sandbox and install its libraries and fonts.",
  ),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") {
        return yield* Console.log(
          "Nothing to set up: Hobotnica's headless browser runs as is on this system.",
        );
      }
      const fs = yield* FileSystem.FileSystem;
      const isRoot = (yield* HostProcess.UserId) === 0;
      const env = yield* HostProcess.Environment;
      const baseDirPath = yield* setupBaseDir(baseDir);
      // sudo resets the environment, so a chosen home has to be on the command line.
      const setupCommand = yield* resolveRootCliCommand(
        PreviewBrowserHost.SETUP_SUBCOMMAND,
        Option.isSome(baseDir) || env.HOBOTNICA_HOME !== undefined
          ? ["--base-dir", baseDirPath]
          : [],
      );
      // Root, unless sudo came from another user, is likely the server's own account.
      const rootWarning =
        isRoot && (env.SUDO_USER ?? "root") === "root" && !PreviewBrowserHost.sandboxDisabled(env)
          ? new PreviewBrowserHost.PreviewBrowserRootError().message
          : undefined;

      const restricted = yield* PreviewBrowserHost.usernsRestricted;
      // The kernel can lack a profile that is on disk, as on a host restored from an image,
      // and only root can read the loaded list, so root reloads it on every run.
      const needsProfile = isRoot ? restricted : yield* PreviewBrowserHost.sandboxBlocked;
      const reloadHint =
        restricted && !isRoot
          ? `\nIf the browser still reports a blocked sandbox, the AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH} is not loaded. To load it, run:\n\n  ${setupCommand}\n`
          : "";
      const browser = yield* installedBrowser(baseDirPath, env);
      const missing = Option.isSome(browser)
        ? yield* PreviewBrowserHost.missingLibraries(browser.value)
        : [];
      const needsFonts = !(yield* fontAvailable);
      const hasApt = yield* fs.exists("/usr/bin/apt-get").pipe(Effect.orElseSucceed(() => false));
      const readyMessage = Option.isSome(browser)
        ? `This host is ready for Hobotnica's headless browser (${browser.value}).`
        : `Chrome's sandbox and fonts are ready here. ${missingBrowserInstructions}`;

      if (!needsProfile && missing.length === 0 && !needsFonts) {
        return yield* Console.log((rootWarning ?? readyMessage) + reloadHint);
      }

      if (!isRoot) {
        if (needsProfile) {
          yield* Console.log(
            `This host blocks the sandbox Hobotnica's headless browser runs in. Setup installs an AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH} that allows it.`,
          );
        }
        if (missing.length > 0) {
          yield* Console.log(
            `Hobotnica's headless browser is missing ${missing.join(", ")}; setup installs them.`,
          );
        }
        if (needsFonts) {
          yield* Console.log(
            "Hobotnica's headless browser needs fontconfig and system fonts; setup installs them.",
          );
        }
        return yield* Console.log(`\nThis needs root. Run:\n\n  ${setupCommand}\n`);
      }

      if (needsProfile) {
        // An existing profile may carry an administrator's edits, so it is reloaded as is.
        const profileOnDisk = yield* fs
          .exists(PreviewBrowserHost.APPARMOR_PROFILE_PATH)
          .pipe(Effect.orElseSucceed(() => false));
        if (!profileOnDisk) {
          yield* fs
            .writeFileString(
              PreviewBrowserHost.APPARMOR_PROFILE_PATH,
              PreviewBrowserHost.APPARMOR_PROFILE,
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new BrowserSetupStepError({
                    step: `write ${PreviewBrowserHost.APPARMOR_PROFILE_PATH}`,
                    detail: cause.message,
                  }),
              ),
            );
        }
        yield* runStep("load the AppArmor profile", "apparmor_parser", [
          "-r",
          PreviewBrowserHost.APPARMOR_PROFILE_PATH,
        ]);
        yield* Console.log(
          profileOnDisk
            ? `Reloaded the AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH} that allows Chrome's sandbox for Hobotnica's headless browser.`
            : `Wrote and loaded the AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH} that allows Chrome's sandbox for Hobotnica's headless browser.`,
        );
      }

      if ((missing.length > 0 || needsFonts) && !hasApt) {
        if (missing.length > 0) {
          yield* Console.log(
            `Hobotnica's headless browser is missing ${missing.join(", ")}. Install them with your package manager, then run this again.`,
          );
        }
        if (needsFonts) {
          yield* Console.log(
            "Hobotnica's headless browser needs fontconfig and system fonts. Install them with your package manager, then run this again.",
          );
        }
        return;
      }
      if (missing.length > 0 || needsFonts) {
        yield* runStep("refresh the package lists", "apt-get", ["update"]);
      }

      if (missing.length > 0) {
        const packages = yield* Effect.forEach(PreviewBrowserHost.DEBIAN_PACKAGES, (names) =>
          Effect.findFirst(names, aptOffers).pipe(Effect.map(Option.getOrElse(() => names[0]!))),
        );
        yield* runStep("install the browser's libraries", "apt-get", [
          "install",
          "-y",
          "--no-install-recommends",
          ...packages,
        ]);
        yield* Console.log("Installed the browser's libraries.");
      }

      if (needsFonts) {
        yield* runStep("install the browser's fonts", "apt-get", [
          "install",
          "-y",
          "--no-install-recommends",
          ...FONT_PACKAGES,
        ]);
        if (!(yield* fontAvailable)) {
          return yield* Console.log(
            "Font packages are installed, but Fontconfig still finds no system font. Check its configuration and run setup again.",
          );
        }
        yield* Console.log(
          "Installed the browser's fonts. Restart the Hobotnica server if browser tabs were already open.",
        );
      }

      yield* Console.log(rootWarning ?? readyMessage);
    }),
  ),
);

export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Manage Hobotnica's headless browser on this host."),
  Command.withSubcommands([browserSetupCommand]),
);
