// @effect-diagnostics-next-line nodeBuiltinImport:off -- fire-and-forget hyprctl focus runs via execFile without adding spawner requirements to HTTP route layers.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";

export const DEFAULT_HYPRLAND_WINDOW_CLASS = "hobotnica-desktop";
export const DEFAULT_HYPRLAND_WINDOW_CLASSES: ReadonlyArray<string> = [
  "hobotnica-desktop",
  "chrome-127.0.0.1__-Hobotnica",
];
export const HYPRLAND_FOCUS_DEBOUNCE_MS = 500;
const HYPRLAND_WINDOW_CLASS_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;
const HYPRLAND_FOCUS_TIMEOUT_MS = 1_500;
const HYPRLAND_LUA_MIN_MINOR = 57;

export type HyprlandExecFile = (
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly timeout: number; readonly windowsHide: boolean },
  onComplete?: (error?: Error | null, stdout?: string) => void,
) => void;

export interface HyprlandFocusGuardState {
  lastTriggeredAtMs: number;
  inFlight: boolean;
  useLuaDispatch: boolean | null;
}

export interface TriggerHyprlandFocusOptions {
  readonly useLua?: boolean;
}

export function createHyprlandFocusGuard(options?: {
  readonly useLuaDispatch?: boolean | null;
}): HyprlandFocusGuardState {
  return {
    lastTriggeredAtMs: Number.NEGATIVE_INFINITY,
    inFlight: false,
    useLuaDispatch: options?.useLuaDispatch ?? null,
  };
}

const defaultGuardState = createHyprlandFocusGuard();

export function validateHyprlandWindowClass(raw: string): string | null {
  if (/[\r\n]/.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    !HYPRLAND_WINDOW_CLASS_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function resolveHyprlandWindowClasses(env: NodeJS.ProcessEnv) {
  const configured = env.HOBOTNICA_HYPRLAND_WINDOW_CLASS?.trim();
  if (configured !== undefined && configured.length > 0) {
    const validated = validateHyprlandWindowClass(configured);
    return validated === null ? null : { classes: [validated], usesDefaultClasses: false };
  }
  return { classes: DEFAULT_HYPRLAND_WINDOW_CLASSES, usesDefaultClasses: true };
}

export function resolveHyprlandFocusWindowClass(input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): string | null {
  if (input.platform !== "linux" || input.env.HOBOTNICA_HYPRLAND_FOCUS?.trim() !== "1") return null;
  return resolveHyprlandWindowClasses(input.env)?.classes[0] ?? null;
}

function isAtLeastLuaVersion(majorText: string, minorText: string): boolean {
  const major = Number.parseInt(majorText, 10);
  const minor = Number.parseInt(minorText, 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return false;
  }
  return major > 0 || (major === 0 && minor >= HYPRLAND_LUA_MIN_MINOR);
}

function parseSemverString(value: unknown): boolean | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/);
  if (match === null) return null;
  return isAtLeastLuaVersion(match[1]!, match[2]!);
}

export function parseHyprlandUsesLuaDispatch(versionJsonOrText: string): boolean {
  const trimmed = versionJsonOrText.trim();
  if (trimmed.length === 0) {
    return false;
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of ["version", "tag", "branch"] as const) {
          const result = parseSemverString(record[key]);
          if (result !== null) {
            return result;
          }
        }
        return false;
      }
    } catch {
      // Fall through to plain-text parsing if output is not valid JSON.
    }
  }

  const headerMatch =
    trimmed.match(/\bHyprland\s+v?(\d+)\.(\d+)/i) ??
    trimmed.match(/\bTag:\s*v?(\d+)\.(\d+)/i) ??
    trimmed.match(/^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/);
  if (headerMatch === null) {
    return false;
  }
  return isAtLeastLuaVersion(headerMatch[1]!, headerMatch[2]!);
}

function hyprlandWindowClassPattern(classes: ReadonlyArray<string>, port?: number) {
  const alternatives =
    port !== undefined
      ? `hobotnica-desktop|(?:chrome|chromium)-127\\.0\\.0\\.1(?::${port})?__(?:${port})?-Hobotnica|Hobotnica`
      : classes.map((entry) => entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return `^(${alternatives})$`;
}

const currentServerPort = Effect.gen(function* () {
  const server = yield* Effect.serviceOption(HttpServer.HttpServer);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  return Option.isSome(server) && NetAddress.isInetAddress(server.value.address)
    ? server.value.address.port
    : Option.map(config, (value) => value.port).valueOrUndefined;
});

export function buildHyprlandFocusArgs(
  windowClass: string | ReadonlyArray<string>,
  useLua: boolean,
  defaultClassesPort?: number,
): ReadonlyArray<string> {
  const classes = typeof windowClass === "string" ? [windowClass] : windowClass;
  const classPattern = hyprlandWindowClassPattern(classes, defaultClassesPort);
  if (useLua) {
    // Double-escape backslashes for the Lua double-quoted string so Hyprland's regex engine sees `\.`.
    const luaStringEscaped = classPattern
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n");
    return ["dispatch", `hl.dsp.focus({ window = "class:${luaStringEscaped}" })`];
  }
  return ["dispatch", "focuswindow", `class:${classPattern}`];
}

const defaultExecFile: HyprlandExecFile = (file, args, options, onComplete) => {
  try {
    const child = NodeChildProcess.execFile(file, [...args], options, (error, stdout) => {
      // Best-effort focus: missing hyprctl or unmatched windows must never break HTTP focus.
      onComplete?.(error, typeof stdout === "string" ? stdout : undefined);
    });
    child.unref();
  } catch (error) {
    // Ignore spawn errors so POST /api/cockpit/focus always responds cleanly.
    onComplete?.(error instanceof Error ? error : new Error("hyprctl spawn failed"));
  }
};

export const triggerHyprlandFocus = Effect.fn("HyprlandFocus.trigger")(function* (
  execFile: HyprlandExecFile = defaultExecFile,
  guard: HyprlandFocusGuardState = defaultGuardState,
  options?: TriggerHyprlandFocusOptions,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  if (platform !== "linux" || env.HOBOTNICA_HYPRLAND_FOCUS?.trim() !== "1") return false;
  const windowClasses = resolveHyprlandWindowClasses(env);
  if (windowClasses === null) {
    return false;
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const elapsedMs = nowMs - guard.lastTriggeredAtMs;
  if (guard.inFlight || (elapsedMs >= 0 && elapsedMs < HYPRLAND_FOCUS_DEBOUNCE_MS)) {
    return false;
  }
  const port = yield* currentServerPort;
  guard.inFlight = true;
  guard.lastTriggeredAtMs = nowMs;
  let completed = false;
  const onComplete = () => {
    if (completed) return;
    completed = true;
    guard.inFlight = false;
  };
  const execOptions = {
    timeout: HYPRLAND_FOCUS_TIMEOUT_MS,
    windowsHide: true,
  } as const;
  const dispatchWithMode = (useLua: boolean) => {
    try {
      execFile(
        "hyprctl",
        buildHyprlandFocusArgs(
          windowClasses.classes,
          useLua,
          windowClasses.usesDefaultClasses ? port : undefined,
        ),
        execOptions,
        onComplete,
      );
      if (execFile.length < 4) {
        onComplete();
      }
    } catch {
      onComplete();
    }
  };

  yield* Effect.sync(() => {
    const explicitOrCachedUseLua = options?.useLua ?? guard.useLuaDispatch;
    if (explicitOrCachedUseLua !== null) {
      dispatchWithMode(explicitOrCachedUseLua);
      return;
    }

    let probeCompleted = false;
    const onProbeComplete = (error?: Error | null, stdout?: string) => {
      if (probeCompleted) return;
      probeCompleted = true;
      const errCode =
        error !== null && error !== undefined && "code" in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      if (errCode === "ENOENT") {
        onComplete();
        return;
      }
      const useLua =
        error === null || error === undefined ? parseHyprlandUsesLuaDispatch(stdout ?? "") : false;
      if (error === null || error === undefined) {
        guard.useLuaDispatch = useLua;
      }
      dispatchWithMode(useLua);
    };

    try {
      execFile("hyprctl", ["version", "-j"], execOptions, onProbeComplete);
      if (execFile.length < 4) {
        onProbeComplete(null, "");
      }
    } catch {
      onComplete();
    }
  });
  return true;
});

export const readHyprlandActiveWindow = Effect.fn("HyprlandFocus.activeWindow")(function* (
  execFile: HyprlandExecFile = defaultExecFile,
) {
  if ((yield* HostProcess.Platform) !== "linux") return null;
  return yield* Effect.callback<string | null>((resume) => {
    const fallback = () => resume(Effect.succeed(null));
    try {
      execFile(
        "hyprctl",
        ["activewindow", "-j"],
        { timeout: 500, windowsHide: true },
        (error, stdout) => {
          if (error || stdout === undefined) return fallback();
          try {
            const active: unknown = JSON.parse(stdout);
            const windowClass =
              typeof active === "object" &&
              active !== null &&
              "class" in active &&
              typeof active.class === "string"
                ? validateHyprlandWindowClass(active.class)
                : null;
            resume(Effect.succeed(windowClass));
          } catch {
            fallback();
          }
        },
      );
    } catch {
      fallback();
    }
  }).pipe(Effect.timeoutOrElse({ duration: "500 millis", orElse: () => Effect.succeed(null) }));
});

export const isHobotnicaWindowFocused = Effect.fn("HyprlandFocus.isHobotnicaFocused")(function* (
  execFile?: HyprlandExecFile,
) {
  const env = yield* HostProcess.Environment;
  const windowClasses = resolveHyprlandWindowClasses(env);
  if (windowClasses === null) return false;
  const port = windowClasses.usesDefaultClasses ? yield* currentServerPort : undefined;
  const active = yield* readHyprlandActiveWindow(execFile);
  return (
    active !== null &&
    new RegExp(hyprlandWindowClassPattern(windowClasses.classes, port)).test(active)
  );
});
