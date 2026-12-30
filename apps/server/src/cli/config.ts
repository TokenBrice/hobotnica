import { assertNoStockSqliteHardlink } from "@hobotnica/shared/devHome";
import * as NetService from "@hobotnica/shared/Net";
import {
  isLocalLoopbackHost,
  isWildcardHost,
  normalizeHostname,
} from "@hobotnica/shared/hostClassification";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  DEFAULT_SIGNAL_EXPORT,
  OtlpHeadersFromString,
  OtlpProtocol,
  type SignalExport,
} from "@hobotnica/shared/observability";
import * as OtelEnvironment from "../lib/otelEnvironment.ts";
import { parsePersistedServerObservabilitySettings } from "@hobotnica/shared/serverSettings";
import { PortSchema } from "@hobotnica/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import { assertNotStockT3Home, expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveHostCliCommand } from "./invocation.ts";

const modeFlag = Flag.Literals("mode", ServerConfig.RuntimeMode.literals).pipe(
  Flag.withHidden,
  Flag.optional,
);
const portFlag = Flag.Int("port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("Port for the HTTP/WebSocket server."),
  Flag.optional,
);
const hostFlag = Flag.String("host").pipe(
  Flag.withDescription(
    "Host/interface to bind (defaults to 127.0.0.1; non-loopback requires HOBOTNICA_ALLOW_NON_LOOPBACK=1).",
  ),
  Flag.optional,
);
export const baseDirFlag = Flag.String("base-dir").pipe(
  Flag.withDescription(
    "Explicit Hobotnica data directory; runtime state is stored under userdata (equivalent to HOBOTNICA_HOME).",
  ),
  Flag.optional,
);
const devUrlFlag = Flag.String("dev-url").pipe(
  Flag.withSchema(Schema.URLFromString),
  Flag.withHidden,
  Flag.optional,
);
const noBrowserFlag = Flag.Boolean("no-browser").pipe(
  Flag.withDescription("Disable automatic browser opening."),
  Flag.optional,
);
const autoBootstrapProjectFromCwdFlag = Flag.Boolean("auto-bootstrap-project-from-cwd").pipe(
  Flag.withDescription(
    "Create a project for the current working directory on startup when missing.",
  ),
  Flag.optional,
);
const logWebSocketEventsFlag = Flag.Boolean("log-websocket-events").pipe(
  Flag.withDescription(
    "Emit server-side logs for outbound WebSocket push traffic (equivalent to HOBOTNICA_LOG_WS_EVENTS).",
  ),
  Flag.withAlias("log-ws-events"),
  Flag.optional,
);

const traceFileConfig = Config.String("HOBOTNICA_TRACE_FILE").pipe(
  Config.option,
  Config.map(Option.getOrUndefined),
);
const traceMaxFilesConfig = Config.Int("HOBOTNICA_TRACE_MAX_FILES").pipe(Config.withDefault(10));

const serverLocationConfig = {
  hobotnicaHome: Config.String("HOBOTNICA_HOME").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  devUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
};

export const logLevelConfig = Config.LogLevel("HOBOTNICA_LOG_LEVEL").pipe(
  Config.withDefault("Info"),
);

const EnvServerConfig = Config.all({
  ...serverLocationConfig,
  logLevel: logLevelConfig,
  traceMinLevel: Config.LogLevel("HOBOTNICA_TRACE_MIN_LEVEL").pipe(Config.withDefault("Info")),
  traceTimingEnabled: Config.Boolean("HOBOTNICA_TRACE_TIMING_ENABLED").pipe(
    Config.withDefault(true),
  ),
  traceFile: traceFileConfig,
  traceMaxBytes: Config.Int("HOBOTNICA_TRACE_MAX_BYTES").pipe(Config.withDefault(10 * 1024 * 1024)),
  traceMaxFiles: traceMaxFilesConfig,
  traceBatchWindowMs: Config.Int("HOBOTNICA_TRACE_BATCH_WINDOW_MS").pipe(Config.withDefault(1_000)),
  otlpTracesUrl: Config.String("HOBOTNICA_OTLP_TRACES_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  otlpMetricsUrl: Config.String("HOBOTNICA_OTLP_METRICS_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  otlpLogsUrl: Config.String("HOBOTNICA_OTLP_LOGS_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  otlpExportIntervalMs: Config.Int("HOBOTNICA_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "HOBOTNICA_OTLP_HEADERS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  otlpProtocol: Config.schema(OtlpProtocol, "HOBOTNICA_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  mode: Config.schema(ServerConfig.RuntimeMode, "HOBOTNICA_MODE").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  port: Config.Port("HOBOTNICA_PORT").pipe(Config.option, Config.map(Option.getOrUndefined)),
  host: Config.String("HOBOTNICA_HOST").pipe(Config.option, Config.map(Option.getOrUndefined)),
  devAllowedOrigins: Config.String("HOBOTNICA_DEV_ALLOWED_ORIGINS").pipe(
    Config.withDefault(""),
    Config.map((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ),
  noBrowser: Config.Boolean("HOBOTNICA_NO_BROWSER").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  autoBootstrapProjectFromCwd: Config.Boolean("HOBOTNICA_AUTO_BOOTSTRAP_PROJECT_FROM_CWD").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  logWebSocketEvents: Config.Boolean("HOBOTNICA_LOG_WS_EVENTS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  allowNonLoopback: Config.String("HOBOTNICA_ALLOW_NON_LOOPBACK").pipe(
    Config.option,
    Config.map((value) => Option.isSome(value) && value.value.trim() === "1"),
  ),
  serviceManaged: Config.Boolean("HOBOTNICA_SERVICE_MANAGED").pipe(Config.withDefault(false)),
});

export interface CliServerFlags {
  readonly mode: Option.Option<ServerConfig.RuntimeMode>;
  readonly port: Option.Option<number>;
  readonly host: Option.Option<string>;
  readonly baseDir: Option.Option<string>;
  readonly cwd: Option.Option<string>;
  readonly devUrl: Option.Option<URL>;
  readonly noBrowser: Option.Option<boolean>;
  readonly autoBootstrapProjectFromCwd: Option.Option<boolean>;
  readonly logWebSocketEvents: Option.Option<boolean>;
}

export interface CliAuthLocationFlags {
  readonly baseDir: Option.Option<string>;
  readonly devUrl?: Option.Option<URL>;
}

export const authLocationFlags = {
  baseDir: baseDirFlag,
  devUrl: devUrlFlag,
} as const;

export const projectLocationFlags = {
  baseDir: baseDirFlag,
} as const;

export const sharedServerCommandFlags = {
  mode: modeFlag,
  port: portFlag,
  host: hostFlag,
  baseDir: baseDirFlag,
  cwd: Argument.String("cwd").pipe(
    Argument.withDescription(
      "Working directory for provider sessions (defaults to the current directory).",
    ),
    Argument.optional,
  ),
  devUrl: devUrlFlag,
  noBrowser: noBrowserFlag,
  autoBootstrapProjectFromCwd: autoBootstrapProjectFromCwdFlag,
  logWebSocketEvents: logWebSocketEventsFlag,
} as const;

const resolveOptionPrecedence = <Value>(
  ...values: ReadonlyArray<Option.Option<Value>>
): Option.Option<Value> => Option.firstSomeOf(values);

const resolveServerLocation = Effect.fn("config.resolveServerLocation")(function* (
  flags: CliAuthLocationFlags,
  env: { readonly hobotnicaHome: string | undefined; readonly devUrl: URL | undefined },
) {
  const devUrl = Option.getOrUndefined(
    resolveOptionPrecedence(flags.devUrl ?? Option.none(), Option.fromUndefinedOr(env.devUrl)),
  );
  const explicitBaseDir = resolveOptionPrecedence(
    flags.baseDir,
    Option.fromUndefinedOr(env.hobotnicaHome),
  ).pipe(Option.filter((value) => value.trim().length > 0));
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(explicitBaseDir));
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: Option.isSome(explicitBaseDir),
  });
  return { baseDir, devUrl, derivedPaths };
});

const resolveCheckedLocation = Effect.fn("config.resolveCheckedLocation")(function* (
  flags: CliAuthLocationFlags,
) {
  const env = yield* Config.all(serverLocationConfig);
  const location = yield* resolveServerLocation(flags, env);
  const { dbPath, secretsDir, serverRuntimeStatePath } = location.derivedPaths;
  for (const path of [
    dbPath,
    `${dbPath}-wal`,
    `${dbPath}-shm`,
    secretsDir,
    serverRuntimeStatePath,
  ]) {
    yield* assertNotStockT3Home(path);
  }
  yield* assertNoStockSqliteHardlink(dbPath);
  return location;
});

/** Locates a data directory without creating, chmodding or probing anything, unlike `resolveServerConfig`. */
export const resolveCliPaths = Effect.fn("config.resolveCliPaths")(function* (
  flags: CliAuthLocationFlags,
) {
  const {
    baseDir,
    derivedPaths: { dbPath, secretsDir, serverRuntimeStatePath },
  } = yield* resolveCheckedLocation(flags);
  return { baseDir, dbPath, secretsDir, serverRuntimeStatePath };
});

/**
 * The config of a home for `update`, which never serves it: only the location is real. Like
 * `resolveCliPaths` it touches nothing, so a rollback cannot create a home or probe a port.
 */
export const resolveUpdateConfig = Effect.fn("config.resolveUpdateConfig")(function* (
  flags: CliAuthLocationFlags,
) {
  const { baseDir, devUrl, derivedPaths } = yield* resolveCheckedLocation(flags);
  yield* assertNotStockT3Home(derivedPaths.settingsPath);
  return ServerConfig.ServerConfig.of({
    ...derivedPaths,
    baseDir,
    devUrl,
    cwd: yield* HostProcess.WorkingDirectory,
    mode: "web",
    host: "127.0.0.1",
    port: ServerConfig.DEFAULT_PORT,
    staticDir: undefined,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "headless",
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    logLevel: "Info",
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 0,
    traceMaxFiles: 0,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
  });
});

const loadPersistedObservabilitySettings = Effect.fn(function* (settingsPath: string) {
  const resolvedSettingsPath = yield* assertNotStockT3Home(settingsPath);
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(resolvedSettingsPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
  }

  const raw = yield* fs.readFileString(resolvedSettingsPath).pipe(Effect.orElseSucceed(() => ""));
  return parsePersistedServerObservabilitySettings(raw);
});

export const resolveServerConfig = Effect.fn("config.resolveServerConfig")(function* (
  flags: CliServerFlags,
  cliLogLevel: Option.Option<LogLevel.LogLevel>,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
    readonly selectAutomaticPort?: (
      preferred: number,
      host: string | undefined,
    ) => Effect.Effect<number, NetService.NetError | CliError.UserError>;
  },
) {
  const { findAvailablePort } = yield* NetService.NetService;
  const selectAutomaticPort = options?.selectAutomaticPort ?? findAvailablePort;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const env = yield* EnvServerConfig;
  const normalizedFlags = {
    mode: flags.mode ?? Option.none(),
    port: flags.port ?? Option.none(),
    host: flags.host ?? Option.none(),
    baseDir: flags.baseDir ?? Option.none(),
    cwd: flags.cwd ?? Option.none(),
    devUrl: flags.devUrl ?? Option.none(),
    noBrowser: flags.noBrowser ?? Option.none(),
    autoBootstrapProjectFromCwd: flags.autoBootstrapProjectFromCwd ?? Option.none(),
    logWebSocketEvents: flags.logWebSocketEvents ?? Option.none(),
  } satisfies CliServerFlags;
  const mode: ServerConfig.RuntimeMode = Option.getOrElse(
    resolveOptionPrecedence(normalizedFlags.mode, Option.fromUndefinedOr(env.mode)),
    () => "web",
  );

  const { baseDir, devUrl, derivedPaths } = yield* resolveServerLocation(normalizedFlags, env);
  const rawCwd = Option.getOrElse(normalizedFlags.cwd, () => process.cwd());
  const cwd = path.resolve(yield* expandHomePath(rawCwd.trim()));
  // An interactive CLI must not start over a discovered server. Lifetime locking
  // and supervisor handoff are separate; this preflight cannot arbitrate two starts.
  if (options?.rejectRunningServer && mode === "web") {
    yield* assertNotStockT3Home(derivedPaths.serverRuntimeStatePath);
    yield* assertNotStockT3Home(path.join(derivedPaths.stateDir, "server-owner.sqlite"));
    const runtime = yield* readLiveServerRuntimeState(derivedPaths.serverRuntimeStatePath);
    // A killed container can leave a record whose PID is now ours.
    if (Option.isSome(runtime) && runtime.value.pid !== process.pid) {
      const { command: openCommand } = yield* resolveHostCliCommand("open", [
        "--base-dir",
        baseDir,
      ]);
      return yield* new CliError.UserError({
        cause: `A Hobotnica server is already running for ${baseDir} (pid ${runtime.value.pid}, ${runtime.value.origin}). To open it, run \`${openCommand}\` to mint a fresh launch URL. To start another server, stop this one first or use a different --base-dir.`,
      });
    }
  }
  yield* assertNotStockT3Home(cwd);
  yield* fs.makeDirectory(cwd, { recursive: true });
  yield* ServerConfig.ensureServerDirectories(derivedPaths);
  const persistedObservabilitySettings = yield* loadPersistedObservabilitySettings(
    derivedPaths.settingsPath,
  );
  const serverTracePath = env.traceFile ?? derivedPaths.serverTracePath;
  yield* assertNotStockT3Home(serverTracePath);
  yield* assertNotStockT3Home(path.dirname(serverTracePath));
  yield* fs.makeDirectory(path.dirname(serverTracePath), { recursive: true });
  const startupPresentation = options?.startupPresentation ?? "browser";
  const isHeadlessStartup = startupPresentation === "headless";
  const noBrowser = Option.getOrElse(
    resolveOptionPrecedence(
      isHeadlessStartup ? Option.some(true) : Option.none(),
      normalizedFlags.noBrowser,
      Option.fromUndefinedOr(env.noBrowser),
    ),
    () => mode === "desktop",
  );
  const autoBootstrapProjectFromCwd = Option.getOrElse(
    resolveOptionPrecedence(
      Option.fromUndefinedOr(options?.forceAutoBootstrapProjectFromCwd),
      isHeadlessStartup ? Option.some(false) : Option.none(),
      normalizedFlags.autoBootstrapProjectFromCwd,
      Option.fromUndefinedOr(env.autoBootstrapProjectFromCwd),
    ),
    () => mode === "web",
  );
  const logWebSocketEvents = Option.getOrElse(
    resolveOptionPrecedence(
      normalizedFlags.logWebSocketEvents,
      Option.fromUndefinedOr(env.logWebSocketEvents),
    ),
    () => Boolean(devUrl),
  );
  const staticDir = devUrl ? undefined : yield* ServerConfig.resolveStaticDir();
  const explicitHost = resolveOptionPrecedence(
    normalizedFlags.host,
    Option.fromUndefinedOr(env.host),
  ).pipe(
    Option.map((host) =>
      isWildcardHost(host) || isLocalLoopbackHost(host) ? normalizeHostname(host) : host,
    ),
  );
  const host = Option.getOrElse(explicitHost, () => "127.0.0.1");
  if (!isLocalLoopbackHost(host) && !env.allowNonLoopback) {
    return yield* new CliError.UserError({
      cause: `Refusing to bind non-loopback host "${host}". Hobotnica binds strictly to loopback (127.0.0.1) by default. Set HOBOTNICA_ALLOW_NON_LOOPBACK=1 to explicitly opt in to non-loopback binding.`,
    });
  }
  const port = yield* Option.match(
    resolveOptionPrecedence(normalizedFlags.port, Option.fromUndefinedOr(env.port)),
    {
      onSome: (value) => Effect.succeed(value),
      onNone: () => {
        if (mode === "desktop") {
          return Effect.succeed(ServerConfig.DEFAULT_PORT);
        }
        return selectAutomaticPort(ServerConfig.DEFAULT_PORT, host);
      },
    },
  );
  const logLevel = Option.getOrElse(cliLogLevel, () => env.logLevel);

  const otel = yield* OtelEnvironment.load;

  const signalExport: SignalExport = {
    protocol: env.otlpProtocol,
    headers: env.otlpHeaders,
    exportIntervalMs: env.otlpExportIntervalMs,
  };
  const traces = OtelEnvironment.resolveSignalEndpoint(
    otel,
    "traces",
    { url: env.otlpTracesUrl, export: signalExport },
    persistedObservabilitySettings.otlpTracesUrl,
  );
  const metrics = OtelEnvironment.resolveSignalEndpoint(
    otel,
    "metrics",
    { url: env.otlpMetricsUrl, export: signalExport },
    persistedObservabilitySettings.otlpMetricsUrl,
  );
  const logs = OtelEnvironment.resolveSignalEndpoint(
    otel,
    "logs",
    { url: env.otlpLogsUrl, export: signalExport },
    persistedObservabilitySettings.otlpLogsUrl,
  );

  const config: ServerConfig.ServerConfig["Service"] = {
    logLevel,
    traceMinLevel: env.traceMinLevel,
    traceTimingEnabled: env.traceTimingEnabled,
    traceBatchWindowMs: env.traceBatchWindowMs,
    traceMaxBytes: env.traceMaxBytes,
    traceMaxFiles: env.traceMaxFiles,
    otlpTracesUrl: traces?.url,
    otlpMetricsUrl: metrics?.url,
    otlpLogsUrl: logs?.url,
    otlpTracesExport: traces?.export ?? signalExport,
    otlpMetricsExport: metrics?.export ?? signalExport,
    otlpLogsExport: logs?.export ?? signalExport,
    ...(traces !== undefined ? { otlpTracesSource: traces.source } : {}),
    ...(traces?.variable !== undefined ? { otlpTracesVariable: traces.variable } : {}),
    ...(metrics !== undefined ? { otlpMetricsSource: metrics.source } : {}),
    ...(metrics?.variable !== undefined ? { otlpMetricsVariable: metrics.variable } : {}),
    ...(logs !== undefined ? { otlpLogsSource: logs.source } : {}),
    ...(logs?.variable !== undefined ? { otlpLogsVariable: logs.variable } : {}),
    otelEnvironment: otel,
    mode,
    port,
    cwd,
    baseDir,
    ...derivedPaths,
    serverTracePath,
    host,
    staticDir,
    devUrl,
    devAllowedOrigins: env.devAllowedOrigins,
    noBrowser,
    startupPresentation,
    ...(env.serviceManaged ? { serviceManaged: true } : {}),
    autoBootstrapProjectFromCwd,
    logWebSocketEvents,
  };

  return config;
});
