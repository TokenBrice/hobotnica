// @effect-diagnostics-next-line nodeBuiltinImport:off - O_RDONLY/O_NOFOLLOW flags for TOCTOU-safe symlink-free token reads.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, Windows needs a junction, and token import needs lstat/fstat/O_NOFOLLOW/realpath.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Synchronous path joins for pure agy CLI token path helpers.
import * as NodePath from "node:path";

import type { AntigravityAuthMethod, ProviderInstanceId } from "@hobotnica/contracts";
import { assertNotStockT3Home, type StockT3HomeForbiddenError } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  resolveNodeExecutable,
  nodeRuntimeUnavailableMessage,
} from "@hobotnica/shared/nodeRuntime";
import { writePrivateFileAtomically as writeSharedPrivateFileAtomically } from "@hobotnica/shared/privateFile";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@hobotnica/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { AGY_CLI_IMPORT_METHOD_ID } from "@hobotnica/shared/wireConstants";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "./Drivers/AntigravitySkills.ts";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "To use Antigravity, sign in with Google or import your agy CLI sign-in in Settings → Providers & Auth.";
export { AGY_CLI_IMPORT_METHOD_ID };

const AGY_CLI_OAUTH_TOKEN_FILE = "antigravity-oauth-token";
const ANTIGRAVITY_CREDENTIAL_ORIGIN_FILE = "hobotnica-credential-origin.json";
const MAX_AGY_CLI_TOKEN_BYTES = 64 * 1024;
const MAX_BACKUP_FILE_BYTES = 1024 * 1024;
// Leave headroom for the CLI's roughly 1 GB unpack on memory-backed /tmp mounts.
const MIN_ANTIGRAVITY_RUNTIME_TEMP_FREE_BYTES = 2n * 1024n * 1024n * 1024n;

const maxAuthorizationUrlLength = 16_384;
const maxBrowserHelperLineLength =
  Math.max(ANTIGRAVITY_AUTH_BROWSER_MARKER.length, ANTIGRAVITY_AUTH_STDOUT_PREFIX.length) +
  maxAuthorizationUrlLength +
  2;
const maxStdoutLineBytes = 16 * 1024 * 1024;
const authPrefixBytes = new TextEncoder().encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
const decodeUrl = Schema.decodeUnknownEffect(Schema.URLFromString);
const decodeBrowserHelperUrl = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const ProfileSettingsFile = Schema.Struct({
  auth: Schema.Struct({ type: Schema.String }),
  gcp: Schema.optional(
    Schema.Struct({
      project: Schema.optional(Schema.String),
      location: Schema.optional(Schema.String),
    }),
  ),
});
const encodeProfileSettings = Schema.encodeSync(Schema.fromJsonString(ProfileSettingsFile));
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;
const browserPreflightUrl = "https://example.invalid/t3-antigravity-browser-preflight";

const removedEnvironmentKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tokenPath: string;
  readonly tempDirectory: string;
  readonly browserCommand: string;
  readonly caBundlePath?: string;
}

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  readonly apiKey: string;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

export function antigravityAuthUsesBrowser(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAuthLabel(authMethod: AntigravityAuthMethod): string {
  switch (authMethod) {
    case "oauth-personal":
      return "Google account";
    case "oauth-business":
      return "Gemini Enterprise";
    case "gemini-api-key":
      return "Gemini API key";
    case "agent-platform":
      return "Agent Platform";
  }
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.";
    case "gemini-api-key":
      return auth.apiKey ? null : "Enter a Gemini API key in the Antigravity provider settings.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "Agent Platform needs an API key, or a GCP project and location, in the Antigravity provider settings.";
  }
}

/**
 * `auth.type` names the selected method so a native logout clears only that method's credentials
 * instead of every stored token. Never holds a credential.
 */
function antigravityProfileSettings(auth: AntigravityAuthConfig): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return `${encodeProfileSettings({
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  })}\n`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function authSupportError(detail: string) {
  return new AcpErrors.AcpTransportError({ detail, cause: undefined });
}

// The 1.5 CLI answers `authenticate` with this internal error when it has no sign-in and no display.
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  return (
    (isAcpRequestError(error) &&
      (error.code === -32000 ||
        (error.code === -32603 && error.errorMessage.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)))) ||
    (isAcpTransportError(error) && error.detail === ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)
  );
}

export interface AntigravityInstanceDirectories {
  readonly profile: string;
  /** Linux only: holds `runtimeTemp` in shared /tmp. `claimAntigravityRuntimeTemp` checks its owner. */
  readonly runtimeTempRoot?: string;
  readonly runtimeTemp: string;
  /**
   * Where Linux falls back to, and what it used before /tmp. Keep beside the profile: 120-character
   * archive members under its longer name would exceed Windows' 260-character limit.
   */
  readonly stateRuntimeTemp: string;
}

/**
 * Hashes the instance ID so case-only differences stay separate on case-insensitive filesystems.
 * Linux's runtime temp is short because sockets bound under TMPDIR must fit in 108 bytes. A 1 GB
 * unpack rules out $XDG_RUNTIME_DIR. Its hash covers `stateDir`: a start sweeps only its own server's.
 */
export const resolveAntigravityInstanceDirectories = Effect.fn(
  "resolveAntigravityInstanceDirectories",
)(function* (stateDir: string, instanceId: ProviderInstanceId) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const hash = (value: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map((bytes) => Hex.encode(bytes)));
  const key = yield* hash(instanceId);
  const profile = path.join(stateDir, "providers", "antigravity", key);
  const stateRuntimeTemp = path.join(stateDir, "antigravity-tmp", key.slice(0, 12));
  const inState: AntigravityInstanceDirectories = {
    profile,
    runtimeTemp: stateRuntimeTemp,
    stateRuntimeTemp,
  };
  const uid = yield* HostProcess.UserId;
  if ((yield* HostProcess.Platform) !== "linux" || uid === undefined) return inState;
  const owner = yield* hash(`${path.resolve(stateDir)}\0${instanceId}`);
  const runtimeTempRoot = path.join("/tmp", `hbt-agy-${uid}-${owner.slice(0, 10)}`);
  // One level down, so the sweep's renames and prefix scan stay inside the owner-only root.
  return { ...inState, runtimeTempRoot, runtimeTemp: path.join(runtimeTempRoot, "t") };
});

/** Without following a symlink: a directory only this user can enter. */
const isOwnerOnlyDirectory = Effect.fn("antigravityAuthSupport.isOwnerOnlyDirectory")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const uid = yield* HostProcess.UserId;
  const info = yield* fs.lstat(directory);
  return (
    info.type === "Directory" &&
    uid !== undefined &&
    Option.contains(info.uid, uid) &&
    (info.mode & 0o077) === 0
  );
});

/** The runtime loads the libraries it unpacks, which a noexec mount refuses. */
const allowsExecution = Effect.fn("antigravityAuthSupport.allowsExecution")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const probe = yield* fs.makeTempFileScoped({ directory, prefix: "x-" });
  yield* fs.chmod(probe, 0o700);
  return yield* Effect.promise(() =>
    NodeFSP.access(probe, NodeFS.constants.X_OK).then(
      () => true,
      () => false,
    ),
  );
}, Effect.scoped);

const availableBytes = (directory: string) =>
  Effect.tryPromise({
    try: async () => {
      const stats = await NodeFSP.statfs(directory);
      return BigInt(stats.bavail) * BigInt(stats.bsize);
    },
    catch: () => "StatfsFailed" as const,
  });

export interface AntigravityRuntimeTempProbes {
  readonly allowsExecution?: (directory: string) => Effect.Effect<boolean>;
  readonly availableBytes?: typeof availableBytes;
}

const hasEnoughFreeSpace = (directory: string, probe = availableBytes) =>
  probe(directory).pipe(
    Effect.map((bytes) => bytes >= MIN_ANTIGRAVITY_RUNTIME_TEMP_FREE_BYTES),
    Effect.orElseSucceed(() => false),
  );

/**
 * Creates the short root in shared /tmp and returns `runtimeTemp`, or `stateRuntimeTemp` when the
 * root cannot be used. Call before each launch: a /tmp cleaner may have removed the root, letting
 * another user take its name. An unexpected root is never repaired, since others may have written to it.
 */
export const claimAntigravityRuntimeTemp = Effect.fn("claimAntigravityRuntimeTemp")(function* (
  directories: AntigravityInstanceDirectories,
  probes: AntigravityRuntimeTempProbes = {},
) {
  const root = directories.runtimeTempRoot;
  if (root === undefined) return directories.runtimeTemp;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executable = yield* Effect.gen(function* () {
    yield* assertNotStockT3Home(root);
    // Without the sticky bit, other users could replace the root after this check.
    const parent = yield* fs.stat(path.dirname(root));
    if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) return false;
    yield* fs
      .makeDirectory(root, { mode: 0o700 })
      .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
    return (
      (yield* isOwnerOnlyDirectory(root)) &&
      (yield* (probes.allowsExecution ?? allowsExecution)(root))
    );
  }).pipe(Effect.orElseSucceed(() => false));
  if (executable && (yield* hasEnoughFreeSpace(root, probes.availableBytes))) {
    return directories.runtimeTemp;
  }
  yield* Effect.logWarning(
    executable
      ? "Could not confirm 2 GiB free in the short Antigravity runtime temp directory. Falling back to the state directory."
      : "The short Antigravity runtime temp directory is not usable. Browser sockets may exceed the path limit.",
    { root },
  );
  return directories.stateRuntimeTemp;
});

/** Runtime temps a driver start may sweep. Another user's root in shared /tmp is left alone. */
export const sweepableAntigravityRuntimeTemps = Effect.fn("sweepableAntigravityRuntimeTemps")(
  function* (directories: AntigravityInstanceDirectories) {
    const root = directories.runtimeTempRoot;
    const owned =
      root !== undefined &&
      (yield* isOwnerOnlyDirectory(root).pipe(Effect.orElseSucceed(() => false)));
    return owned
      ? [directories.runtimeTemp, directories.stateRuntimeTemp]
      : [directories.stateRuntimeTemp];
  },
);

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
  runtimeTempDirectory?: string,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Windows treats environment keys as case-insensitive. Remove aliases too.
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  // Put the GCP pair in settings.json because GOOGLE_API_KEY takes precedence in the environment.
  const credential =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? { GEMINI_API_KEY: auth.apiKey }
      : auth.authMethod === "agent-platform" && auth.apiKey
        ? { GOOGLE_API_KEY: auth.apiKey }
        : {};
  // Each launch unpacks about 1 GB; use T3-owned temp so the driver can reclaim files after force-kill.
  const tempDirectory = runtimeTempDirectory ?? profile.tempDirectory;
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring
    // entry for every profile, unless it believes it runs over SSH. Sign-in then uses `--login`.
    ...(auth.authMethod === "oauth-personal"
      ? { SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
    ...(profile.platform === "win32"
      ? { TEMP: tempDirectory, TMP: tempDirectory }
      : { TMPDIR: tempDirectory }),
  };
}

class AntigravitySkillLinkError extends Schema.TaggedError<AntigravitySkillLinkError>()(
  "AntigravitySkillLinkError",
  { link: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Antigravity user configuration at ${this.link}.`;
  }
}

const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "skills.json"],
] as const;

/** Private GEMINI_HOME isolates credentials/hooks/MCP; link global skills and rules from the real ~/.gemini. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  const links = antigravityUserSkillDirectories(path, input.profileDirectory);
  const targets = antigravityUserSkillDirectories(path, userGemini);
  const directoryType = input.platform === "win32" ? "junction" : "dir";
  for (const [link, target, type] of [
    [links[0], targets[0], directoryType],
    [links[1], targets[1], directoryType],
    // File symlinks need elevation or Developer Mode on Windows, so config files are copied there.
    ...(input.platform === "win32"
      ? []
      : antigravityUserConfigFiles.map(
          (segments) =>
            [
              path.join(input.profileDirectory, ...segments),
              path.join(userGemini, ...segments),
              "file",
            ] as const,
        )),
  ] as const) {
    yield* Effect.gen(function* () {
      // The harness creates these folders itself, and mkdir fails on a dangling link.
      if (!(yield* fs.exists(target))) {
        const linked = yield* fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (linked) yield* fs.remove(link);
        return;
      }
      const existing = yield* fs.readLink(link).pipe(
        Effect.map((value): string | undefined => path.resolve(path.dirname(link), value)),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        // An empty folder is the harness's placeholder from a launch without the link.
        // rmdir refuses a non-empty folder, so content added meanwhile is never deleted.
        Effect.catch((error) =>
          Effect.tryPromise({
            try: () => NodeFSP.rmdir(link),
            catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
          }).pipe(
            Effect.as(undefined),
            Effect.mapError(() => error),
          ),
        ),
      );
      if (existing === target) return;
      if (existing !== undefined) {
        yield* fs.remove(link);
      }
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(target, link, type),
        catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity user configuration is not linked into the profile.", {
          link,
          target,
          error,
        }),
      ),
    );
  }
});

const RuleCopiesJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeRuleCopies = Schema.decodeUnknownOption(RuleCopiesJson);
const encodeRuleCopies = Schema.encodeSync(RuleCopiesJson);

/** Copies refresh each launch; the recorded copy keeps a file the profile owns or edited untouched. */
const copyAntigravityUserConfigFiles = Effect.fn("copyAntigravityUserConfigFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly userHome: string;
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
    const readOptional = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
    const manifestText = yield* readOptional(manifestPath);
    const copies: Record<string, string> = {
      ...Option.getOrElse(decodeRuleCopies(manifestText), () => ({})),
    };
    for (const segments of antigravityUserConfigFiles) {
      const key = segments.join("/");
      const link = path.join(input.profileDirectory, ...segments);
      const target = path.join(input.userHome, ".gemini", ...segments);
      yield* Effect.gen(function* () {
        const current = yield* readOptional(link);
        if (current !== undefined && current !== copies[key]) {
          delete copies[key];
          return;
        }
        const source = yield* readOptional(target);
        if (source === undefined) {
          if (current !== undefined) yield* fs.remove(link);
          delete copies[key];
          return;
        }
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.writeFileString(link, source);
        copies[key] = source;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity user configuration is not copied into the profile.", {
            link,
            target,
            error,
          }),
        ),
      );
    }
    yield* fs
      .writeFileString(manifestPath, encodeRuleCopies(copies))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity rule copy record could not be written.", { error }),
        ),
      );
  },
);

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
  readonly tempDirectory?: string;
}) {
  const auth = input.auth ?? ANTIGRAVITY_PERSONAL_AUTH;
  const baseEnv = input.baseEnv ?? (yield* HostProcess.Environment);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome =
    input.userHome ??
    resolveAntigravityUserHome(platform, baseEnv, yield* HostProcess.HomeDirectory);
  const runtimeExecutablePath =
    input.runtimeExecutablePath ??
    (yield* resolveNodeExecutable("Antigravity sign-in", input.baseEnv).pipe(
      Effect.mapError(
        (cause) =>
          new AcpErrors.AcpTransportError({
            detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
            cause,
          }),
      ),
    ));
  const helperExecutable =
    platform === "win32" ? runtimeExecutablePath.replaceAll("\\", "/") : runtimeExecutablePath;
  const browserArguments = [helperExecutable, "-e", browserHelperSource, "--", "%s"];
  const browserCommand = browserArguments.map(quoteBrowserArgument).join(" ");
  if (
    browserCommand.includes(platform === "win32" ? ";" : ":") ||
    helperExecutable.includes("\r") ||
    helperExecutable.includes("\n") ||
    helperExecutable.includes("\0") ||
    helperExecutable.includes("%s")
  ) {
    return yield* authSupportError(
      "The Hobotnica runtime path cannot be used to suppress Antigravity browser launches.",
    );
  }

  const geminiHome = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const tempDirectory = input.tempDirectory ?? path.join(acpDirectory, "tmp");
  let caBundlePath: string | undefined;
  if (platform === "linux") {
    // Bundled Python may look for certificates at paths absent on this distribution.
    // Relative paths would resolve differently when the agent runs in the project directory.
    for (const candidate of [
      baseEnv.NIX_SSL_CERT_FILE,
      "/etc/ssl/certs/ca-bundle.crt",
      "/etc/ssl/certs/ca-certificates.crt",
      "/etc/pki/tls/certs/ca-bundle.crt",
      "/etc/ssl/cert.pem",
    ]) {
      if (
        candidate &&
        path.isAbsolute(candidate) &&
        (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
      ) {
        caBundlePath = candidate;
        break;
      }
    }
  }
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "acp_token.json"),
    tempDirectory,
    browserCommand,
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
  };
  const environment = antigravityEnvironment(profile, baseEnv, auth);
  yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(helperExecutable, ["-e", browserHelperSource, "--", browserPreflightUrl], {
        env: environment,
        extendEnv: false,
        shell: false,
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 4_096 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (
      Number(exitCode) !== 0 ||
      stdout.bytes !== 0 ||
      stdout.truncated ||
      stderr.truncated ||
      stderr.text !== `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"${browserPreflightUrl}"\n`
    ) {
      return yield* authSupportError("Antigravity browser suppression could not be verified.");
    }
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(authSupportError("Antigravity browser suppression verification timed out.")),
    }),
    Effect.mapError((error) =>
      error._tag === "AcpTransportError"
        ? error
        : authSupportError("Antigravity browser suppression could not be verified."),
    ),
  );

  for (const directory of [geminiHome, acpDirectory, tempDirectory]) {
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          authSupportError("The Antigravity profile directory could not be created."),
        ),
      );
    if (platform !== "win32") {
      yield* fs
        .chmod(directory, 0o700)
        .pipe(
          Effect.mapError(() =>
            authSupportError("The Antigravity profile directory permissions could not be set."),
          ),
        );
    }
  }
  yield* fs
    .writeFileString(path.join(acpDirectory, "settings.json"), antigravityProfileSettings(auth))
    .pipe(
      Effect.mapError(() =>
        authSupportError("The Antigravity profile settings could not be written."),
      ),
    );
  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });
  if (platform === "win32") {
    yield* copyAntigravityUserConfigFiles({ profileDirectory: geminiHome, userHome });
  }
  return profile;
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
  readonly runtimeTempDirectory?: string;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.installation.executablePath,
    args: [
      "acp",
      "--gemini-dir",
      input.profile.geminiHome,
      "--app-data-dir",
      // The CLI joins this beneath gemini-dir, including when the value is absolute.
      "antigravity-acp",
    ],
    cwd: input.cwd,
    env: antigravityEnvironment(
      input.profile,
      input.baseEnv,
      input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
      input.runtimeTempDirectory,
    ),
    extendEnv: false,
  };
}

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export const parseAntigravityAuthorizationUrl = Effect.fn("parseAntigravityAuthorizationUrl")(
  function* (
    authorizationUrl: string,
    kind: "loopback" | "code" = "loopback",
  ): Effect.fn.Return<AntigravityAuthorizationUrl, AcpErrors.AcpError> {
    const invalidUrl = () =>
      authSupportError("Antigravity returned an invalid Google sign-in URL.");
    if (authorizationUrl.length > maxAuthorizationUrlLength || /\s/.test(authorizationUrl)) {
      return yield* invalidUrl();
    }
    const url = yield* decodeUrl(authorizationUrl).pipe(Effect.mapError(invalidUrl));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("response_type").length !== 1 ||
      url.searchParams.get("response_type") !== "code" ||
      state === null ||
      state.length === 0 ||
      state.length > 512 ||
      /\s/.test(state) ||
      redirectUri === null ||
      (kind === "loopback"
        ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
        : redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI)
    ) {
      return yield* invalidUrl();
    }
    if (kind === "code") return { authorizationUrl, redirectUri, state };
    const redirect = yield* decodeUrl(redirectUri).pipe(Effect.mapError(invalidUrl));
    if (Number(redirect.port) < 1_024) return yield* invalidUrl();
    return { authorizationUrl, redirectUri, state };
  },
);

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > maxAuthorizationUrlLength || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url === null ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function makeAntigravityStdoutTransform(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  const handleLine = Effect.fn("antigravityAuthSupport.handleStdoutLine")(function* (
    line: Uint8Array,
  ) {
    if (!authPrefixBytes.every((byte, index) => line[index] === byte)) return [line];
    const message = new TextDecoder().decode(line).replace(/\r?\n$/, "");
    const request = yield* parseAntigravityAuthorizationUrl(
      message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length),
    );
    if (!input.onAuthorizationUrl) {
      return yield* authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE);
    }
    yield* input.onAuthorizationUrl(request.authorizationUrl);
    return [];
  });

  return (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ): Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpErrors.AcpError> =>
    Stream.suspend(() => {
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const finishLine = () => {
        const line = Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return line;
      };
      return stdout.pipe(
        Stream.mapEffect(
          Effect.fn("antigravityAuthSupport.splitStdoutLines")(function* (chunk: Uint8Array) {
            const lines: Uint8Array[] = [];
            let offset = 0;
            while (offset < chunk.byteLength) {
              const newline = chunk.indexOf(10, offset);
              const end = newline === -1 ? chunk.byteLength : newline + 1;
              const part = chunk.subarray(offset, end);
              if (pendingBytes + part.byteLength > maxStdoutLineBytes) {
                return yield* authSupportError(
                  "Antigravity sent a protocol line that is too large.",
                );
              }
              pending.push(part);
              pendingBytes += part.byteLength;
              if (newline !== -1) lines.push(finishLine());
              offset = end;
            }
            return lines;
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.suspend(() => (pendingBytes > 0 ? Stream.succeed(finishLine()) : Stream.empty)),
        ),
        Stream.mapEffect(handleLine),
        Stream.flatMap(Stream.fromIterable),
      );
    });
}

export function makeAntigravityStderrHandler(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  let pending = "";
  // Untraced: this runs for every stderr line.
  const handleLine = Effect.fnUntraced(function* (line: string) {
    const message = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (message.length > maxBrowserHelperLineLength) return;
    const url = message.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
      ? Effect.succeed(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length))
      : message.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)
        ? decodeBrowserHelperUrl(message.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        : undefined;
    if (url === undefined) return;
    yield* url.pipe(
      Effect.flatMap(parseAntigravityAuthorizationUrl),
      Effect.matchEffect({
        onFailure: () => Effect.void,
        onSuccess: (request) =>
          input.onAuthorizationUrl
            ? input.onAuthorizationUrl(request.authorizationUrl)
            : Effect.fail(authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)),
      }),
    );
  });

  return Effect.fn("antigravityAuthSupport.handleStderr")(function* (text: string) {
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > maxBrowserHelperLineLength) pending = "";
    yield* Effect.forEach(lines, handleLine, { discard: true });
  });
}

export class AgyCliTokenImportError extends Schema.TaggedError<AgyCliTokenImportError>()(
  "AgyCliTokenImportError",
  {
    reason: Schema.Literals([
      "missing",
      "not-regular-file",
      "wrong-owner",
      "unsafe-permissions",
      "too-large",
      "invalid-json",
      "invalid-shape",
      "io-error",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing":
        return "No agy CLI sign-in token was found.";
      case "not-regular-file":
        return "The agy CLI token path must be a regular file, not a symlink or directory.";
      case "wrong-owner":
        return "The agy CLI token file is not owned by the current user.";
      case "unsafe-permissions":
        return "The agy CLI token file permissions are too broad. Set mode 0600 before importing.";
      case "too-large":
        return "The agy CLI token file exceeds the 64 KiB size limit.";
      case "invalid-json":
        return "The agy CLI token file does not contain valid JSON.";
      case "invalid-shape":
        return "The agy CLI token file does not contain a valid OAuth token.";
      case "io-error":
        return "Could not read or store the agy CLI token file.";
    }
  }
}

export type AgyCliTokenInspection =
  | { readonly available: true; readonly accountEmail?: string }
  | { readonly available: false };

export interface AgyCliTokenCheckOptions {
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly expectedUid?: number;
}

export interface AntigravityCredentialOrigin {
  readonly origin: "agy-cli-import" | "oauth-code";
  readonly importedAt?: string | undefined;
}

export interface AntigravityTokenBackup {
  readonly previousToken: Uint8Array | null;
  readonly previousOrigin: Uint8Array | null;
}

const AntigravityCredentialOriginJson = Schema.fromJsonString(
  Schema.Struct({
    origin: Schema.Literals(["agy-cli-import", "oauth-code"]),
    importedAt: Schema.optional(Schema.String),
  }),
);
const decodeCredentialOrigin = Schema.decodeUnknownOption(AntigravityCredentialOriginJson);
const encodeCredentialOrigin = Schema.encodeSync(AntigravityCredentialOriginJson);

export function resolveAgyCliTokenPath(homeDir: string): string {
  return NodePath.join(homeDir, ".gemini", "antigravity-cli", AGY_CLI_OAUTH_TOKEN_FILE);
}

function resolveProfileTokenPath(profileDir: string): string {
  return NodePath.join(profileDir, "antigravity-acp", AGY_CLI_OAUTH_TOKEN_FILE);
}

function resolveProfileOriginPath(profileDir: string): string {
  return NodePath.join(profileDir, "antigravity-acp", ANTIGRAVITY_CREDENTIAL_ORIGIN_FILE);
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function parseValidatedAgyCliTokenJson(
  text: string,
): { readonly accountEmail?: string } | { readonly error: "invalid-json" | "invalid-shape" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "invalid-json" };
  }
  if (!isPlainRecord(parsed)) {
    return { error: "invalid-shape" };
  }
  const token = parsed.token;
  if (!isPlainRecord(token)) {
    return { error: "invalid-shape" };
  }
  const accessToken = token.access_token;
  const refreshToken = token.refresh_token;
  if (
    (accessToken !== undefined && typeof accessToken !== "string") ||
    (refreshToken !== undefined && typeof refreshToken !== "string")
  ) {
    return { error: "invalid-shape" };
  }
  const hasAccessToken = typeof accessToken === "string" && accessToken.trim().length > 0;
  const hasRefreshToken = typeof refreshToken === "string" && refreshToken.trim().length > 0;
  if (!hasAccessToken && !hasRefreshToken) {
    return { error: "invalid-shape" };
  }
  const rawEmail = parsed.id_token_email;
  if (rawEmail !== undefined && rawEmail !== null && typeof rawEmail !== "string") {
    return { error: "invalid-shape" };
  }
  const rawAuthMethod = parsed.auth_method;
  if (rawAuthMethod !== undefined && rawAuthMethod !== null && typeof rawAuthMethod !== "string") {
    return { error: "invalid-shape" };
  }
  const trimmedEmail = typeof rawEmail === "string" ? rawEmail.trim() : "";
  return trimmedEmail.length > 0 ? { accountEmail: trimmedEmail } : {};
}

const readValidatedAgyCliTokenFile = Effect.fn(
  "antigravityAuthSupport.readValidatedAgyCliTokenFile",
)(function* (
  sourcePath: string,
  options?: AgyCliTokenCheckOptions,
): Effect.fn.Return<
  { readonly rawBytes: Buffer; readonly accountEmail?: string },
  StockT3HomeForbiddenError | AgyCliTokenImportError
> {
  const platform = options?.platform ?? (yield* HostProcess.Platform);
  const stockCheckOptions = options?.homeDir ? { homeDir: options.homeDir } : undefined;
  yield* assertNotStockT3Home(sourcePath, stockCheckOptions);

  const lstat = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(sourcePath),
    catch: (cause) => {
      const code = errnoCode(cause);
      return new AgyCliTokenImportError({
        reason: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "io-error",
        cause,
      });
    },
  });
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    return yield* new AgyCliTokenImportError({ reason: "not-regular-file" });
  }

  const parentRealpath = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(NodePath.dirname(sourcePath)),
    catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
  });
  yield* assertNotStockT3Home(parentRealpath, stockCheckOptions);

  const sourceRealpath = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(sourcePath),
    catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
  });
  yield* assertNotStockT3Home(sourceRealpath, stockCheckOptions);
  if (sourceRealpath !== NodePath.join(parentRealpath, NodePath.basename(sourcePath))) {
    return yield* new AgyCliTokenImportError({ reason: "not-regular-file" });
  }

  const expectedUid =
    options?.expectedUid ??
    (platform !== "win32" && typeof process.getuid === "function" ? process.getuid() : undefined);
  if (expectedUid !== undefined && lstat.uid !== expectedUid) {
    return yield* new AgyCliTokenImportError({ reason: "wrong-owner" });
  }
  if (platform !== "win32" && (lstat.mode & 0o077) !== 0) {
    return yield* new AgyCliTokenImportError({ reason: "unsafe-permissions" });
  }
  if (lstat.size > MAX_AGY_CLI_TOKEN_BYTES) {
    return yield* new AgyCliTokenImportError({ reason: "too-large" });
  }
  if (lstat.size === 0) {
    return yield* new AgyCliTokenImportError({ reason: "invalid-json" });
  }

  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  const rawBytes = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => NodeFSP.open(sourcePath, openFlags),
          catch: (cause) => {
            const code = errnoCode(cause);
            return new AgyCliTokenImportError({
              reason:
                code === "ELOOP"
                  ? "not-regular-file"
                  : code === "ENOENT" || code === "ENOTDIR"
                    ? "missing"
                    : "io-error",
              cause,
            });
          },
        }),
        (fh) => Effect.promise(() => fh.close().catch(() => undefined)),
      );
      const fstat = yield* Effect.tryPromise({
        try: () => handle.stat(),
        catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
      });
      if (!fstat.isFile() || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
        return yield* new AgyCliTokenImportError({ reason: "not-regular-file" });
      }
      if (expectedUid !== undefined && fstat.uid !== expectedUid) {
        return yield* new AgyCliTokenImportError({ reason: "wrong-owner" });
      }
      if (platform !== "win32" && (fstat.mode & 0o077) !== 0) {
        return yield* new AgyCliTokenImportError({ reason: "unsafe-permissions" });
      }
      if (fstat.size > MAX_AGY_CLI_TOKEN_BYTES) {
        return yield* new AgyCliTokenImportError({ reason: "too-large" });
      }
      const buffer = Buffer.allocUnsafe(MAX_AGY_CLI_TOKEN_BYTES + 1);
      let totalRead = 0;
      while (totalRead <= MAX_AGY_CLI_TOKEN_BYTES) {
        const chunk = yield* Effect.tryPromise({
          try: () => handle.read(buffer, totalRead, buffer.length - totalRead, null),
          catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
        });
        if (chunk.bytesRead === 0) break;
        totalRead += chunk.bytesRead;
      }
      if (totalRead > MAX_AGY_CLI_TOKEN_BYTES) {
        return yield* new AgyCliTokenImportError({ reason: "too-large" });
      }
      return Buffer.from(buffer.subarray(0, totalRead));
    }),
  );

  const decodedText = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(rawBytes),
    catch: () => new AgyCliTokenImportError({ reason: "invalid-json" }),
  });
  const validated = parseValidatedAgyCliTokenJson(decodedText);
  if ("error" in validated) {
    return yield* new AgyCliTokenImportError({ reason: validated.error });
  }
  return {
    rawBytes,
    ...(validated.accountEmail ? { accountEmail: validated.accountEmail } : {}),
  };
});

const writePrivateFileAtomically = (
  destinationPath: string,
  contents: Uint8Array | string,
  platform: NodeJS.Platform,
) =>
  writeSharedPrivateFileAtomically(destinationPath, contents, { platform, sync: true }).pipe(
    Effect.mapError((cause) => new AgyCliTokenImportError({ reason: "io-error", cause })),
  );

export const inspectAgyCliTokenFile = Effect.fn("antigravityAuthSupport.inspectAgyCliTokenFile")(
  function* (
    sourcePath: string,
    options?: AgyCliTokenCheckOptions,
  ): Effect.fn.Return<AgyCliTokenInspection> {
    return yield* readValidatedAgyCliTokenFile(sourcePath, options).pipe(
      Effect.map((validated): AgyCliTokenInspection => ({
        available: true,
        ...(validated.accountEmail ? { accountEmail: validated.accountEmail } : {}),
      })),
      Effect.orElseSucceed((): AgyCliTokenInspection => ({ available: false })),
    );
  },
);

export const readProfileAccountEmail = Effect.fn("antigravityAuthSupport.readProfileAccountEmail")(
  function* (
    profileDirectory: string,
    options?: AgyCliTokenCheckOptions,
  ): Effect.fn.Return<string | undefined> {
    if (!profileDirectory.trim()) return undefined;
    const tokenPath = resolveProfileTokenPath(NodePath.resolve(profileDirectory));
    return yield* readValidatedAgyCliTokenFile(tokenPath, options).pipe(
      Effect.map((validated) => validated.accountEmail),
      Effect.orElseSucceed((): string | undefined => undefined),
    );
  },
);

const readOptionalProfileFile = Effect.fn("antigravityAuthSupport.readOptionalProfileFile")(
  function* (filePath: string): Effect.fn.Return<Uint8Array | null, AgyCliTokenImportError> {
    const lstat = yield* Effect.tryPromise({
      try: () => NodeFSP.lstat(filePath),
      catch: (cause) => {
        const code = errnoCode(cause);
        return code === "ENOENT" || code === "ENOTDIR"
          ? undefined
          : new AgyCliTokenImportError({ reason: "io-error", cause });
      },
    }).pipe(
      Effect.catchIf(
        (error): error is undefined => error === undefined,
        () => Effect.succeed(null),
      ),
    );
    if (lstat === null) return null;
    if (!lstat.isFile() || lstat.isSymbolicLink()) {
      return yield* new AgyCliTokenImportError({ reason: "not-regular-file" });
    }
    if (lstat.size > MAX_BACKUP_FILE_BYTES) {
      return yield* new AgyCliTokenImportError({ reason: "too-large" });
    }
    const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => NodeFSP.open(filePath, openFlags),
            catch: (cause) => {
              const code = errnoCode(cause);
              if (code === "ENOENT" || code === "ENOTDIR") {
                return undefined;
              }
              return new AgyCliTokenImportError({
                reason: code === "ELOOP" ? "not-regular-file" : "io-error",
                cause,
              });
            },
          }),
          (fh) => Effect.promise(() => fh.close().catch(() => undefined)),
        );
        const fstat = yield* Effect.tryPromise({
          try: () => handle.stat(),
          catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
        });
        if (!fstat.isFile() || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
          return yield* new AgyCliTokenImportError({ reason: "not-regular-file" });
        }
        if (fstat.size > MAX_BACKUP_FILE_BYTES) {
          return yield* new AgyCliTokenImportError({ reason: "too-large" });
        }
        const chunks: Array<Buffer> = [];
        let totalRead = 0;
        const chunkSize = 16 * 1024;
        while (totalRead <= MAX_BACKUP_FILE_BYTES) {
          const buf = Buffer.allocUnsafe(chunkSize);
          const { bytesRead } = yield* Effect.tryPromise({
            try: () => handle.read(buf, 0, chunkSize, null),
            catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
          });
          if (bytesRead === 0) break;
          totalRead += bytesRead;
          if (totalRead > MAX_BACKUP_FILE_BYTES) {
            return yield* new AgyCliTokenImportError({ reason: "too-large" });
          }
          chunks.push(buf.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, totalRead);
      }),
    ).pipe(
      Effect.catchIf(
        (error): error is undefined => error === undefined,
        () => Effect.succeed(null),
      ),
    );
  },
);

const unlinkIfPresent = (targetPath: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.unlink(targetPath),
    catch: (cause) => {
      const code = errnoCode(cause);
      return code === "ENOENT" || code === "ENOTDIR"
        ? undefined
        : new AgyCliTokenImportError({ reason: "io-error", cause });
    },
  }).pipe(
    Effect.catchIf(
      (error) => error === undefined,
      () => Effect.void,
    ),
  );

export const restoreAntigravityTokenBackup = Effect.fn(
  "antigravityAuthSupport.restoreAntigravityTokenBackup",
)(function* (
  profileDirectory: string,
  backup: AntigravityTokenBackup,
  options?: { readonly homeDir?: string; readonly platform?: NodeJS.Platform },
): Effect.fn.Return<
  void,
  StockT3HomeForbiddenError | AgyCliTokenImportError,
  SecureRandom.SecureRandom
> {
  const platform = options?.platform ?? (yield* HostProcess.Platform);
  const profileDir = NodePath.resolve(profileDirectory);
  const acpDir = NodePath.join(profileDir, "antigravity-acp");
  const tokenPath = resolveProfileTokenPath(profileDir);
  const originPath = resolveProfileOriginPath(profileDir);
  const stockCheckOptions = options?.homeDir ? { homeDir: options.homeDir } : undefined;

  yield* assertNotStockT3Home(profileDir, stockCheckOptions);
  yield* assertNotStockT3Home(acpDir, stockCheckOptions);
  yield* assertNotStockT3Home(tokenPath, stockCheckOptions);
  yield* assertNotStockT3Home(originPath, stockCheckOptions);

  if (backup.previousToken !== null || backup.previousOrigin !== null) {
    yield* Effect.tryPromise({
      try: () => NodeFSP.mkdir(acpDir, { recursive: true, mode: 0o700 }),
      catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
    });
    const acpRealpath = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(acpDir),
      catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
    });
    yield* assertNotStockT3Home(acpRealpath, stockCheckOptions);
    if (platform !== "win32") {
      yield* Effect.tryPromise({
        try: () => NodeFSP.chmod(acpDir, 0o700),
        catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
      });
    }
  }

  let firstError: AgyCliTokenImportError | undefined;
  const recordFailure = <R>(effect: Effect.Effect<void, AgyCliTokenImportError, R>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          firstError ??= error;
        }),
      ),
    );

  if (backup.previousToken !== null) {
    yield* recordFailure(writePrivateFileAtomically(tokenPath, backup.previousToken, platform));
  } else {
    yield* recordFailure(unlinkIfPresent(tokenPath));
  }

  if (backup.previousOrigin !== null) {
    yield* recordFailure(writePrivateFileAtomically(originPath, backup.previousOrigin, platform));
  } else {
    yield* recordFailure(unlinkIfPresent(originPath));
  }

  if (firstError !== undefined) {
    return yield* firstError;
  }
});

export const importAgyCliTokenToProfile = Effect.fn(
  "antigravityAuthSupport.importAgyCliTokenToProfile",
)(function* (input: {
  readonly sourcePath: string;
  readonly profileDirectory: string;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly expectedUid?: number;
}): Effect.fn.Return<
  {
    readonly tokenPath: string;
    readonly originPath: string;
    readonly backup: AntigravityTokenBackup;
    readonly accountEmail?: string;
  },
  StockT3HomeForbiddenError | AgyCliTokenImportError,
  SecureRandom.SecureRandom
> {
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const stockCheckOptions = input.homeDir ? { homeDir: input.homeDir } : undefined;
  const profileDir = NodePath.resolve(input.profileDirectory);
  const acpDir = NodePath.join(profileDir, "antigravity-acp");
  const tokenPath = resolveProfileTokenPath(profileDir);
  const originPath = resolveProfileOriginPath(profileDir);

  yield* assertNotStockT3Home(profileDir, stockCheckOptions);
  yield* assertNotStockT3Home(acpDir, stockCheckOptions);
  yield* assertNotStockT3Home(tokenPath, stockCheckOptions);
  yield* assertNotStockT3Home(originPath, stockCheckOptions);

  const validated = yield* readValidatedAgyCliTokenFile(input.sourcePath, {
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    platform,
    ...(input.expectedUid !== undefined ? { expectedUid: input.expectedUid } : {}),
  });

  yield* Effect.tryPromise({
    try: () => NodeFSP.mkdir(acpDir, { recursive: true, mode: 0o700 }),
    catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
  });
  const acpRealpath = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(acpDir),
    catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
  });
  yield* assertNotStockT3Home(acpRealpath, stockCheckOptions);
  if (platform !== "win32") {
    yield* Effect.tryPromise({
      try: () => NodeFSP.chmod(acpDir, 0o700),
      catch: (cause) => new AgyCliTokenImportError({ reason: "io-error", cause }),
    });
  }

  const backup: AntigravityTokenBackup = {
    previousToken: yield* readOptionalProfileFile(tokenPath),
    previousOrigin: yield* readOptionalProfileFile(originPath),
  };

  const importedAt = DateTime.formatIso(yield* DateTime.now);
  const originContents = `${encodeCredentialOrigin({ origin: "agy-cli-import", importedAt })}\n`;
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      yield* writePrivateFileAtomically(tokenPath, validated.rawBytes, platform);
      yield* writePrivateFileAtomically(originPath, originContents, platform).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? restoreAntigravityTokenBackup(profileDir, backup, {
                ...(input.homeDir ? { homeDir: input.homeDir } : {}),
                platform,
              }).pipe(Effect.ignore)
            : Effect.void,
        ),
      );
    }),
  );

  return {
    tokenPath,
    originPath,
    backup,
    ...(validated.accountEmail ? { accountEmail: validated.accountEmail } : {}),
  };
});

export const readAntigravityCredentialOrigin = Effect.fn(
  "antigravityAuthSupport.readAntigravityCredentialOrigin",
)(function* (
  profileDirectory: string,
  options?: { readonly homeDir?: string },
): Effect.fn.Return<AntigravityCredentialOrigin | undefined> {
  const originPath = resolveProfileOriginPath(NodePath.resolve(profileDirectory));
  const stockCheckOptions = options?.homeDir ? { homeDir: options.homeDir } : undefined;
  return yield* Effect.gen(function* () {
    yield* assertNotStockT3Home(originPath, stockCheckOptions);
    const lstat = yield* Effect.tryPromise({
      try: () => NodeFSP.lstat(originPath),
      catch: () => undefined,
    });
    if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size > MAX_AGY_CLI_TOKEN_BYTES) {
      return undefined;
    }
    const raw = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(originPath, "utf8"),
      catch: () => undefined,
    });
    return Option.getOrUndefined(decodeCredentialOrigin(raw));
  }).pipe(Effect.catch(() => Effect.undefined));
});

export const clearAntigravityCredentialOrigin = Effect.fn(
  "antigravityAuthSupport.clearAntigravityCredentialOrigin",
)(function* (
  profileDirectory: string,
  options?: { readonly homeDir?: string },
): Effect.fn.Return<void, StockT3HomeForbiddenError | AgyCliTokenImportError> {
  const profileDir = NodePath.resolve(profileDirectory);
  const originPath = resolveProfileOriginPath(profileDir);
  const stockCheckOptions = options?.homeDir ? { homeDir: options.homeDir } : undefined;
  yield* assertNotStockT3Home(profileDir, stockCheckOptions);
  yield* assertNotStockT3Home(originPath, stockCheckOptions);
  yield* unlinkIfPresent(originPath);
});

export const clearImportedAntigravityToken = Effect.fn(
  "antigravityAuthSupport.clearImportedAntigravityToken",
)(function* (
  profileDirectory: string,
  options?: { readonly homeDir?: string },
): Effect.fn.Return<void, StockT3HomeForbiddenError | AgyCliTokenImportError> {
  const profileDir = NodePath.resolve(profileDirectory);
  const tokenPath = resolveProfileTokenPath(profileDir);
  const originPath = resolveProfileOriginPath(profileDir);
  const stockCheckOptions = options?.homeDir ? { homeDir: options.homeDir } : undefined;
  yield* assertNotStockT3Home(profileDir, stockCheckOptions);
  yield* assertNotStockT3Home(tokenPath, stockCheckOptions);
  yield* assertNotStockT3Home(originPath, stockCheckOptions);
  yield* unlinkIfPresent(tokenPath);
  yield* unlinkIfPresent(originPath);
});
