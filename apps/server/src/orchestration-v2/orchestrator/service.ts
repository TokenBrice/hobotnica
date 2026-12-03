import * as Context from "effect/Context";
import type { OrchestratorV2Shape } from "../Orchestrator.ts";

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- Preserve the existing service key for callers of the facade.
  "hobotnica/orchestration-v2/Orchestrator/OrchestratorV2",
) {}
