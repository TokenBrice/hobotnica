// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off -- Standalone Node watch launcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const serverDir = NodePath.resolve(import.meta.dirname, "..");
const entry = "src/bin.ts";

const IGNORED_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /\.(?:test|spec)\.[cm]?[jt]sx?$/iu,
  /(?:^|\/)(?:__fixtures__|testkit|testUtils|testFixtures)(?:\/|$)/u,
];

export function shouldTriggerDevRestart(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return !IGNORED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

export interface DevChildProcess {
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface DevSupervisorOptions {
  readonly serverDir: string;
  readonly entry: string;
  readonly spawn: () => DevChildProcess;
  readonly isWrittenSinceStart: (filePath: string, startedAt: number) => boolean;
  readonly debounceMs?: number;
  readonly killGraceMs?: number;
  readonly now?: () => number;
  readonly setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout?: (handle: ReturnType<typeof setTimeout> | undefined) => void;
  readonly log?: (message: string) => void;
  readonly error?: (err: unknown) => void;
  readonly onFinalExit?: (exitCode: number) => void;
}

export function createDevSupervisor(options: DevSupervisorOptions) {
  const debounceMs = options.debounceMs ?? 200;
  const killGraceMs = options.killGraceMs ?? 5_000;
  const now = options.now ?? (() => Date.now());
  const scheduleTimer = options.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
  const cancelTimer =
    options.clearTimeout ??
    ((handle) => {
      if (handle !== undefined) clearTimeout(handle);
    });
  const log = options.log ?? ((message) => console.log(message));
  const logError = options.error ?? ((err) => console.error(err));

  let child: DevChildProcess | undefined;
  let startedAt = 0;
  let restartPending = false;
  let stopping = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let killEscalation: ReturnType<typeof setTimeout> | undefined;
  const changedPaths = new Set<string>();

  const clearKillEscalation = () => {
    cancelTimer(killEscalation);
    killEscalation = undefined;
  };

  const scheduleKillEscalation = (target: DevChildProcess) => {
    clearKillEscalation();
    killEscalation = scheduleTimer(() => {
      killEscalation = undefined;
      if (child === target) {
        target.kill("SIGKILL");
      }
    }, killGraceMs);
  };

  const start = () => {
    startedAt = now();
    restartPending = false;
    clearKillEscalation();
    const spawned = options.spawn();
    child = spawned;
    spawned.on("error", (err) => logError(err));
    spawned.on("close", (code, signal) => {
      if (child !== spawned) return;
      child = undefined;
      clearKillEscalation();
      if (stopping) {
        const exitCode = code ?? (signal === null ? 1 : 128 + NodeOS.constants.signals[signal]);
        options.onFinalExit?.(exitCode);
        return;
      }
      if (restartPending) {
        start();
        if (changedPaths.size > 0 && debounce === undefined) {
          debounce = scheduleTimer(flush, debounceMs);
        }
        return;
      }
      log(
        `[dev] '${options.entry}' exited (${signal ?? code}). Waiting for file changes before restarting...`,
      );
      if (changedPaths.size > 0 && debounce === undefined) {
        debounce = scheduleTimer(flush, debounceMs);
      }
    });
  };

  const flush = () => {
    debounce = undefined;
    if (stopping) {
      changedPaths.clear();
      return;
    }
    if (restartPending) {
      // Preserve edits arriving while shutting down so they are re-checked after respawn.
      return;
    }
    const changed = [...changedPaths].find((file) => options.isWrittenSinceStart(file, startedAt));
    changedPaths.clear();
    if (changed === undefined) return;
    log(
      `[dev] Restarting '${options.entry}': ${NodePath.relative(options.serverDir, changed)} changed`,
    );
    if (!child) {
      start();
      return;
    }
    restartPending = true;
    const shuttingDown = child;
    shuttingDown.kill("SIGTERM");
    if (child === shuttingDown) {
      scheduleKillEscalation(shuttingDown);
    }
  };

  const onChange = (filePath: string) => {
    if (stopping || !shouldTriggerDevRestart(filePath)) return;
    changedPaths.add(filePath);
    if (!restartPending) {
      debounce ??= scheduleTimer(flush, debounceMs);
    }
  };

  const stop = (signal: NodeJS.Signals) => {
    stopping = true;
    cancelTimer(debounce);
    debounce = undefined;
    changedPaths.clear();
    if (child) {
      const target = child;
      target.kill(signal);
      if (child === target) {
        scheduleKillEscalation(target);
      }
    }
  };

  return {
    start,
    onChange,
    stop,
    get activeChild() {
      return child;
    },
    get isRestartPending() {
      return restartPending;
    },
  };
}

if (import.meta.main) {
  const packageDirs = [
    serverDir,
    ...NodeFS.globSync("../../packages/*/package.json", { cwd: serverDir }).map((file) =>
      NodePath.resolve(serverDir, NodePath.dirname(file)),
    ),
  ];

  // `node --watch` cannot be used: on Windows, libuv reports NTFS last-access updates as changes,
  // so merely reading a source file (or an installed dependency directory) restarted the server.
  // A path counts as changed only when it is gone or written since the running server started.
  const isWrittenSinceStart = (filePath: string, startedAt: number) => {
    try {
      const stats = NodeFS.statSync(filePath);
      return !stats.isDirectory() && Math.max(stats.mtimeMs, stats.ctimeMs) >= startedAt;
    } catch {
      return true;
    }
  };

  const supervisor = createDevSupervisor({
    serverDir,
    entry,
    spawn: () =>
      NodeChildProcess.spawn(process.execPath, [entry, ...process.argv.slice(2)], {
        cwd: serverDir,
        stdio: "inherit",
      }),
    isWrittenSinceStart,
    onFinalExit: (exitCode) => {
      process.exitCode = exitCode;
    },
  });

  // Watch only each workspace package's src and package.json, never its node_modules.
  const watchers = packageDirs.flatMap((dir) => {
    const src = NodePath.join(dir, "src");
    return [
      NodeFS.watch(dir, (_event, name) => {
        if (name === "package.json") supervisor.onChange(NodePath.join(dir, name));
      }),
      ...(NodeFS.existsSync(src)
        ? [
            NodeFS.watch(src, { recursive: true }, (_event, name) =>
              supervisor.onChange(name ? NodePath.join(src, name) : src),
            ),
          ]
        : []),
    ];
  });

  const stopAll = (signal: NodeJS.Signals) => {
    for (const watcher of watchers) watcher.close();
    supervisor.stop(signal);
  };
  process.on("SIGINT", () => stopAll("SIGINT"));
  process.on("SIGTERM", () => stopAll("SIGTERM"));
  process.on("SIGHUP", () => stopAll("SIGTERM"));

  supervisor.start();
}
