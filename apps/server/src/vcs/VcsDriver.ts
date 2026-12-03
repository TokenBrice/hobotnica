import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { VcsError, VcsListRemotesResult, VcsRepositoryIdentity } from "@hobotnica/contracts";
import type * as VcsProcess from "./VcsProcess.ts";

export class VcsDriver extends Context.Service<
  VcsDriver,
  {
    readonly execute: (
      input: Omit<VcsProcess.VcsProcessInput, "command">,
    ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
    readonly detectRepository: (
      cwd: string,
    ) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
    readonly listRemotes: (cwd: string) => Effect.Effect<VcsListRemotesResult, VcsError>;
  }
>()("hobotnica/vcs/VcsDriver") {}
