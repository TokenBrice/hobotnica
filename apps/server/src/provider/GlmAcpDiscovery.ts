import { ProviderInstanceId, type ProviderInstanceConfig } from "@hobotnica/contracts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { GLM_REGISTRY_AGENT_ID } from "@hobotnica/shared/wireConstants";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export const GLM_ACP_INSTANCE_ID = ProviderInstanceId.make("glm-acp");
export const GLM_ACP_BINARY_NAME = "glm-acp-agent";

const GLM_ACP_ENV_OVERRIDE = "HOBOTNICA_GLM_ACP_AGENT";

interface ValidatedCandidate {
  readonly path: string;
  readonly mtimeMs: number;
}

const binaryCandidatesForPlatform = (platform: NodeJS.Platform): ReadonlyArray<string> =>
  platform === "win32"
    ? [`${GLM_ACP_BINARY_NAME}.exe`, GLM_ACP_BINARY_NAME]
    : [GLM_ACP_BINARY_NAME];

const readPathEntries = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ReadonlyArray<string> => {
  const rawPath = platform === "win32" ? (env.PATH ?? env.Path ?? env.path) : env.PATH;
  if (!rawPath) return [];
  const delimiter = platform === "win32" ? ";" : ":";
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const segment of rawPath.split(delimiter)) {
    const normalized = platform === "win32" ? segment.trim().replace(/^"+|"+$/g, "") : segment;
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push(normalized);
  }
  return entries;
};

/**
 * An absolute, executable regular file outside stock `~/.t3`, by its own path and its real
 * path. Stat-only, so discovery and seeding never spawn the binary.
 */
export const validateGlmExecutableCandidate = Effect.fnUntraced(function* (
  candidatePath: string,
  platform: NodeJS.Platform,
): Effect.fn.Return<ValidatedCandidate | null, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  if (!path.isAbsolute(candidatePath)) return null;

  const safeCandidate = yield* assertNotStockT3Home(candidatePath).pipe(Effect.option);
  if (Option.isNone(safeCandidate)) return null;

  const fileSystem = yield* FileSystem.FileSystem;
  const resolvedPath = yield* fileSystem.realPath(candidatePath).pipe(Effect.option);
  if (Option.isNone(resolvedPath)) return null;

  if (resolvedPath.value !== candidatePath) {
    const safeResolved = yield* assertNotStockT3Home(resolvedPath.value).pipe(Effect.option);
    if (Option.isNone(safeResolved)) return null;
  }

  const stat = yield* fileSystem.stat(resolvedPath.value).pipe(Effect.option);
  if (Option.isNone(stat) || stat.value.type !== "File") return null;

  if (platform === "win32") {
    const ext = path.extname(resolvedPath.value).toLowerCase();
    if (ext === ".cmd" || ext === ".bat") return null;
  } else if ((stat.value.mode & 0o111) === 0) {
    return null;
  }

  const mtimeMs = Option.match(stat.value.mtime, {
    onNone: () => 0,
    onSome: (date) => date.getTime(),
  });

  return { path: resolvedPath.value, mtimeMs };
});

// Mirror the GLM flavor's rules in @hobotnica/provider-acp-registry (`glmFlavor.ts`).
const GLM_EXECUTABLE_NAME = /^glm(?:-acp-agent)?(?:\.exe|\.cmd)?$/i;

const isGlmExecutableName = (commandPath: string): boolean =>
  GLM_EXECUTABLE_NAME.test(commandPath.split(/[\\/]/).pop() ?? "");

const configString = (config: unknown, key: string): string => {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return "";
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" ? value.trim() : "";
};

/**
 * A configured executable decides first, then a configured agent id, exactly as the GLM
 * flavor does. Only an instance with neither falls back to the canonical `glm-acp` id or a
 * GLM name, so `glm-acp` or `OpenCode (GLM)` running OpenCode is never GLM and never repaired.
 */
export const isGlmAcpInstance = (instanceId: string, instance: ProviderInstanceConfig): boolean => {
  if (instance.driver !== "acpRegistry") return false;
  const commandPath = configString(instance.config, "commandPath");
  if (commandPath.length > 0) return isGlmExecutableName(commandPath);
  const agentId = configString(instance.config, "agentId");
  if (agentId.length > 0) return agentId === GLM_REGISTRY_AGENT_ID;
  return (
    instanceId === GLM_ACP_INSTANCE_ID ||
    instanceId.toLowerCase().includes("glm") ||
    (instance.displayName ?? "").toLowerCase().includes("glm")
  );
};

export const discoverLocalGlmAcpExecutable = Effect.fn("GlmAcpDiscovery.discover")(
  function* (): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const cwd = yield* HostProcess.WorkingDirectory;

    const envOverride = env[GLM_ACP_ENV_OVERRIDE]?.trim();
    if (envOverride && envOverride.length > 0 && path.isAbsolute(envOverride)) {
      const validated = yield* validateGlmExecutableCandidate(envOverride, platform);
      if (validated !== null) return validated.path;
    }

    const binaryNames = binaryCandidatesForPlatform(platform);
    for (const entry of readPathEntries(env, platform)) {
      const directory = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
      for (const binaryName of binaryNames) {
        const validated = yield* validateGlmExecutableCandidate(
          path.join(directory, binaryName),
          platform,
        );
        if (validated !== null) return validated.path;
      }
    }

    const rawXdgDataHome = env.XDG_DATA_HOME?.trim();
    const trimmedHome = homeDir.trim();
    const xdgDataHome =
      rawXdgDataHome && path.isAbsolute(rawXdgDataHome)
        ? rawXdgDataHome
        : trimmedHome.length > 0
          ? path.join(trimmedHome, ".local", "share")
          : undefined;
    if (xdgDataHome === undefined) return null;

    const installRoot = path.join(xdgDataHome, GLM_ACP_BINARY_NAME);
    const safeInstallRoot = yield* assertNotStockT3Home(installRoot).pipe(Effect.option);
    if (Option.isNone(safeInstallRoot)) return null;

    const entries = yield* fileSystem
      .readDirectory(installRoot)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));

    const xdgCandidates: Array<{
      readonly path: string;
      readonly fileMtimeMs: number;
      readonly dirMtimeMs: number;
      readonly entry: string;
    }> = [];

    for (const entry of entries) {
      const subdirPath = path.join(installRoot, entry);
      const subdirStat = yield* fileSystem.stat(subdirPath).pipe(Effect.option);
      if (Option.isNone(subdirStat) || subdirStat.value.type !== "Directory") continue;

      const dirMtimeMs = Option.match(subdirStat.value.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      });

      for (const binaryName of binaryNames) {
        const validated = yield* validateGlmExecutableCandidate(
          path.join(subdirPath, binaryName),
          platform,
        );
        if (validated !== null) {
          xdgCandidates.push({
            path: validated.path,
            fileMtimeMs: validated.mtimeMs,
            dirMtimeMs,
            entry,
          });
          break;
        }
      }
    }

    if (xdgCandidates.length === 0) return null;

    // Subdirectory names are commit hashes rather than semver, so newest mtime wins.
    xdgCandidates.sort(
      (a, b) =>
        b.fileMtimeMs - a.fileMtimeMs ||
        b.dirMtimeMs - a.dirMtimeMs ||
        b.entry.localeCompare(a.entry),
    );
    return xdgCandidates[0]!.path;
  },
);
