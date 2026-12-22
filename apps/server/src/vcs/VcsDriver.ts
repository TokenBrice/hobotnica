import type * as Effect from "effect/Effect";

import type { VcsError } from "@hobotnica/contracts";
import type * as VcsProcess from "./VcsProcess.ts";

/** Types the runner `managedGit` and `legacyVerificationRefs` take; delete with them. */
export interface VcsDriver {
  readonly Service: {
    readonly execute: (
      input: Omit<VcsProcess.VcsProcessInput, "command">,
    ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
  };
}
