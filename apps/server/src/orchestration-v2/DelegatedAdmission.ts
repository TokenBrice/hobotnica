import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";

/** Process-per-session drivers start one agent process for every in-flight delegated turn. */
export const DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS = 12;

type AdmissionAdapter = Pick<
  ProviderAdapter.ProviderAdapterV2["Service"],
  "maxConcurrentDelegatedSessions" | "defaultReadOnlyForResearchDelegates"
>;

export const delegatedAdmissionLimit = (adapter: AdmissionAdapter): number => {
  const declared = adapter.maxConcurrentDelegatedSessions;
  return declared !== undefined && Number.isSafeInteger(declared) && declared > 0
    ? declared
    : DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS;
};

/** Read-only access applies only where the target driver declares it can enforce it. */
export const resolvedWorkspaceAccess = (
  requested: "read_only" | undefined,
  adapter: AdmissionAdapter,
): "read_only" | undefined =>
  requested === "read_only" && adapter.defaultReadOnlyForResearchDelegates === true
    ? "read_only"
    : undefined;

/**
 * What an agent-driven run on a bound delegate takes from its thread, re-decided against the
 * run's own target so a provider switch cannot carry a binding the new driver does not support.
 */
export const delegatedRunBinding = (
  thread: { readonly delegatedAdmissionLimit?: number; readonly workspaceAccess?: "read_only" },
  adapter: AdmissionAdapter | undefined,
): { readonly delegatedAdmissionLimit?: number; readonly workspaceAccess?: "read_only" } => {
  if (thread.delegatedAdmissionLimit === undefined) return {};
  if (adapter === undefined) return { delegatedAdmissionLimit: thread.delegatedAdmissionLimit };
  const workspaceAccess = resolvedWorkspaceAccess(thread.workspaceAccess, adapter);
  return {
    delegatedAdmissionLimit: delegatedAdmissionLimit(adapter),
    ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
  };
};
