import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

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
