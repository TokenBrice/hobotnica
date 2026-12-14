import { makeRuntime, type AcpSessionRuntimeOptions } from "../server/AcpSessionRuntime.ts";

export { acpScopedNativeId } from "../server/acpAdapterHelpers.ts";
export { acpPostSettleWakeEvidence } from "../server/acpPostSettle.ts";
export { parseUnifiedCgroupPath } from "../server/acpProcessTree.ts";
export { acpToolCallDiffPatch } from "../server/acpToolProjection.ts";
export { acpPerTurnPromptUsage } from "../server/acpUsage.ts";

export const makeAcpSessionRuntimeWithCertifiedTransport = (
  options: AcpSessionRuntimeOptions,
  executable: string,
  transport: "acp" | "http" | "stdio",
) => makeRuntime(options, new Map([[executable, new Set([transport])]]));
