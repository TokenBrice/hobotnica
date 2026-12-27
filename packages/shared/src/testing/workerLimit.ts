import * as NodeOS from "node:os";

// Vitest starts a worker per core, which multiplies memory use on many-core hosts where agents test
// in several worktrees at once. Starting at 16 cores never raises watch mode, already 8 there.
export const testWorkerLimit = (cores = NodeOS.availableParallelism()) =>
  cores >= 16 ? { maxWorkers: 8 } : {};
