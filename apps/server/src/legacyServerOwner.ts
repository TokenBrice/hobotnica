import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ProcessRunner from "./processRunner.ts";
import { windowsPowerShellPath } from "@hobotnica/shared/windowsSystem";

export const legacyOwnerStartTimeCommand = (
  pid: number,
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
) => {
  const windows = platform === "win32";
  return {
    command: windows ? windowsPowerShellPath(hostEnv) : "ps",
    args: windows
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ]
      : ["-p", String(pid), "-o", "lstart="],
    env: { LC_ALL: "C", TZ: "UTC" },
  };
};

// ps reports whole seconds. Unknown identity (no output) stays conservative.
export const legacyOwnerStartedBeforeRecord = (
  output: string | undefined,
  recordedAt: number,
  platform: NodeJS.Platform,
): boolean => {
  if (output === undefined) return true;
  const trimmed = output.trim();
  const startedAt = Date.parse(platform === "win32" ? trimmed : `${trimmed} UTC`);
  return !Number.isFinite(startedAt) || startedAt <= recordedAt + 1_000;
};

/** Signal 0 only probes existence; EPERM still means alive. */
export const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

export const readProcessStartedAt = Effect.fn("legacyServerOwner.readProcessStartedAt")(
  function* (pid: number) {
    if ((yield* HostProcess.Platform) !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) {
      return undefined;
    }
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = fields[19];
    if (fields[0] === "Z" || ticks === undefined || !/^\d+$/u.test(ticks)) return undefined;
    const bootId = (yield* fs.readFileString("/proc/sys/kernel/random/boot_id")).trim();
    return bootId === "" ? undefined : `${bootId}:${ticks}`;
  },
  Effect.orElseSucceed(() => undefined),
);

// Pre-lock servers publish only runtime state; require start-time proof of PID reuse before treating it as stale.
export const legacyOwnerIsLive = Effect.fn("legacyOwnerIsLive")(function* (state: {
  readonly pid: number;
  readonly startedAt: string;
}) {
  if (!isProcessAlive(state.pid)) return false;
  const recordedAt = Date.parse(state.startedAt);
  if (!Number.isFinite(recordedAt)) return true;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      ...legacyOwnerStartTimeCommand(state.pid, platform, yield* HostProcess.Environment),
      timeout: Duration.seconds(2),
      maxOutputBytes: 16_384,
    })
    .pipe(Effect.option);
  return legacyOwnerStartedBeforeRecord(
    Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
    recordedAt,
    platform,
  );
});
