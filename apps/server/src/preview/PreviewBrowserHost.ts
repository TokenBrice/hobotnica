import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveRootCliCommand } from "../cli/invocation.ts";

export const SETUP_SUBCOMMAND = "browser setup";

export const NO_SANDBOX_SIGNATURE = "No usable sandbox";
/** What chrome-headless-shell prints itself when started sandboxed as root. */
const ROOT_SANDBOX_SIGNATURE = "Running as root without --no-sandbox";

export const sandboxDisabled = (env: Readonly<Record<string, string | undefined>>) =>
  env.HOBOTNICA_SERVER_BROWSER_SANDBOX === "0";

/** Set on Ubuntu 23.10+: unprivileged user namespaces need an AppArmor profile. */
const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const LEGACY_APPARMOR_PROFILE_NAME = "t3-chrome-headless-shell";
const APPARMOR_PROFILE_NAME = "hobotnica-chrome-headless-shell";
export const APPARMOR_PROFILE_PATH = `/etc/apparmor.d/${APPARMOR_PROFILE_NAME}`;

/** Match Ubuntu's Chrome profile; unconfined adds nothing beyond userns. */
export const APPARMOR_PROFILE = `# Written by \`hobotnica browser setup\`: lets Hobotnica's headless browser use Chrome's sandbox.
abi <abi/4.0>,
include <tunables/global>

profile ${APPARMOR_PROFILE_NAME} /**/tools/chrome-headless-shell/*/*/chrome-headless-shell flags=(unconfined) {
  userns,

  include if exists <local/${LEGACY_APPARMOR_PROFILE_NAME}>
  include if exists <local/${APPARMOR_PROFILE_NAME}>
}
`;

/** Ubuntu 24.04 and Debian 13 use some t64 library names; choose names available through apt. */
export const DEBIAN_PACKAGES: ReadonlyArray<ReadonlyArray<string>> = [
  ["libnss3"],
  ["libglib2.0-0t64", "libglib2.0-0"],
  ["libatk1.0-0t64", "libatk1.0-0"],
  ["libatk-bridge2.0-0t64", "libatk-bridge2.0-0"],
  ["libatspi2.0-0t64", "libatspi2.0-0"],
  ["libdbus-1-3"],
  ["libx11-6"],
  ["libxcb1"],
  ["libxcomposite1"],
  ["libxdamage1"],
  ["libxext6"],
  ["libxfixes3"],
  ["libxrandr2"],
  ["libxkbcommon0"],
  ["libgbm1"],
  ["libasound2t64", "libasound2"],
  ["libexpat1"],
];

export class PreviewBrowserSandboxError extends Schema.TaggedError<PreviewBrowserSandboxError>()(
  "PreviewBrowserSandboxError",
  { setupCommand: Schema.String },
) {
  override get message(): string {
    return `This host blocks the sandbox Hobotnica's browser runs in (AppArmor on Ubuntu 23.10+). Run \`${this.setupCommand}\` on the host once to allow it, then try again.`;
  }
}

export class PreviewBrowserLibrariesError extends Schema.TaggedError<PreviewBrowserLibrariesError>()(
  "PreviewBrowserLibrariesError",
  { setupCommand: Schema.String, libraries: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `This host is missing libraries Hobotnica's browser needs (${this.libraries.join(", ")}). Run \`${this.setupCommand}\` on the host to install them, then try again.`;
  }
}

/** Chrome will not start its sandbox as root (crbug.com/638180), which no host setup fixes. */
export class PreviewBrowserRootError extends Schema.TaggedError<PreviewBrowserRootError>()(
  "PreviewBrowserRootError",
  {},
) {
  override get message(): string {
    return "Hobotnica server is running as root; Chrome's sandbox cannot start. Run Hobotnica as a nonroot user. Otherwise set `HOBOTNICA_SERVER_BROWSER_SANDBOX=0` in the Hobotnica server's environment and restart the server; this disables Chrome's sandbox. Manual: `HOBOTNICA_SERVER_BROWSER_SANDBOX=0 hobotnica serve`. Systemd: add `Environment=HOBOTNICA_SERVER_BROWSER_SANDBOX=0` under `[Service]`, reload systemd, then restart the service. `hobotnica browser setup` cannot fix root sandboxing.";
  }
}

export type PreviewBrowserHostError =
  | PreviewBrowserSandboxError
  | PreviewBrowserLibrariesError
  | PreviewBrowserRootError;

const MISSING_LIBRARY = /^\s*(\S+) => not found$/gm;
const LOADER_ERROR = /error while loading shared libraries: ([^:\s]+)/;

export const diagnoseLaunchFailure = Effect.fn("PreviewBrowserHost.diagnoseLaunchFailure")(
  function* (input: {
    readonly executable: string;
    readonly output: string;
    readonly setupCommand: string;
  }) {
    const { setupCommand } = input;
    if (input.output.includes(ROOT_SANDBOX_SIGNATURE)) return new PreviewBrowserRootError();
    if (input.output.includes(NO_SANDBOX_SIGNATURE)) {
      // Playwright reports Chrome's refusal to sandbox as root as a sandbox failure too.
      return (yield* HostProcess.UserId) === 0
        ? new PreviewBrowserRootError()
        : new PreviewBrowserSandboxError({ setupCommand });
    }
    if ((yield* HostProcess.Platform) !== "linux") return undefined;
    const libraries = yield* missingLibraries(input.executable);
    return libraries.length === 0
      ? undefined
      : new PreviewBrowserLibrariesError({ setupCommand, libraries });
  },
);

// Playwright appends Chrome's output only when Chrome ran, and rewrites sandbox refusals
// into a note that drops Chrome's own wording.
export const playwrightLaunchOutput = (cause: unknown) => {
  const message = String(cause);
  return /sandboxing failed/i.test(message)
    ? NO_SANDBOX_SIGNATURE
    : message.includes("Browser logs:")
      ? message
      : undefined;
};

/**
 * How this server explains a Chrome that would not start. sudo resets the environment, so the
 * setup command names this server's home.
 */
export const makeLaunchDiagnosis = Effect.fn("PreviewBrowserHost.makeLaunchDiagnosis")(function* (
  baseDir: string,
) {
  const setupCommand = yield* resolveRootCliCommand(SETUP_SUBCOMMAND, ["--base-dir", baseDir]);
  const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  return {
    setupCommand,
    diagnose: (executable: string, output: string) =>
      diagnoseLaunchFailure({ executable, setupCommand, output }).pipe(
        Effect.provideContext(services),
      ),
  };
});

/** Detect missing libraries with --version; ldd can report misses that NixOS nix-ld provides. */
export const missingLibraries = Effect.fn("PreviewBrowserHost.missingLibraries")(function* (
  executable: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(ChildProcess.make(command, args, { stdin: "ignore" }), { includeStderr: true })
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
  const loaderError = LOADER_ERROR.exec(yield* run(executable, ["--version"]))?.[1];
  if (loaderError === undefined) return [];
  const listed = [...(yield* run("ldd", [executable])).matchAll(MISSING_LIBRARY)].map(
    (match) => match[1]!,
  );
  return listed.length > 0 ? listed : [loaderError];
});

export const usernsRestricted = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(USERNS_RESTRICTION).pipe(
    Effect.map((value) => value.trim() === "1"),
    Effect.orElseSucceed(() => false),
  );
}).pipe(Effect.withSpan("PreviewBrowserHost.usernsRestricted"));

export const existingAppArmorProfile = Effect.fn("PreviewBrowserHost.existingAppArmorProfile")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.findFirst(
      [APPARMOR_PROFILE_PATH, `/etc/apparmor.d/${LEGACY_APPARMOR_PROFILE_NAME}`],
      (path) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)),
    ).pipe(Effect.map(Option.getOrUndefined));
  },
);

/** A profile on disk can still be unloaded; only a failed launch shows that without root. */
export const sandboxBlocked = Effect.gen(function* () {
  if (!(yield* usernsRestricted)) return false;
  return (yield* existingAppArmorProfile()) === undefined;
}).pipe(Effect.withSpan("PreviewBrowserHost.sandboxBlocked"));
