import { create } from "zustand";

import { registerSessionTeardown } from "./store/sessionTeardown.ts";

export interface ApprovalSubmission {
  readonly busy: boolean;
  readonly error: string | null;
}

// Keyed outside the cards: stepping away unmounts a card, and coming back must neither reopen a
// decision that is still in flight nor hide why it failed.
export const approvalSubmissions = create<Readonly<Record<string, ApprovalSubmission>>>(() => ({}));

function setSubmission(key: string, next: ApprovalSubmission | null): void {
  approvalSubmissions.setState((state) => {
    const { [key]: _previous, ...rest } = state;
    return next === null ? rest : { ...rest, [key]: next };
  }, true);
}

/** Runs one decision per request at a time and keeps its failure until the next attempt. */
export async function submitApprovalOnce(key: string, work: () => Promise<unknown>): Promise<void> {
  if (approvalSubmissions.getState()[key]?.busy === true) return;
  const attempt: ApprovalSubmission = { busy: true, error: null };
  // A sign-out clears the entry; a reply that lands later belongs to nobody.
  const settle = (next: ApprovalSubmission | null) => {
    if (approvalSubmissions.getState()[key] === attempt) setSubmission(key, next);
  };
  setSubmission(key, attempt);
  try {
    await work();
    settle(null);
  } catch (error) {
    settle({ busy: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Forgets failures the caller proves gone. A decision in flight keeps its lock. */
export function pruneFailedApprovalSubmissions(isGone: (key: string) => boolean): void {
  approvalSubmissions.setState((state) => {
    const entries = Object.entries(state);
    const kept = entries.filter(([key, submission]) => submission.busy || !isGone(key));
    return kept.length === entries.length ? state : Object.fromEntries(kept);
  }, true);
}

registerSessionTeardown(() => approvalSubmissions.setState({}, true));
