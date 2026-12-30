import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  approvalSubmissions,
  holdApprovalSubmissions,
  pruneFailedApprovalSubmissions,
  submitApprovalOnce,
} from "./approvalSubmissions.ts";
import { runSessionTeardown } from "./store/sessionTeardown.ts";

afterEach(runSessionTeardown);

it("runs one decision per request at a time and keeps a failure until the next attempt", async () => {
  const first = Promise.withResolvers<void>();
  const attempt = submitApprovalOnce("a", () => first.promise);
  const duplicate = vi.fn(async () => undefined);
  await submitApprovalOnce("a", duplicate);
  expect(duplicate).not.toHaveBeenCalled();

  pruneFailedApprovalSubmissions(() => true);
  expect(approvalSubmissions.getState().a?.busy).toBe(true);
  first.reject(new Error("offline"));
  await attempt;
  expect(approvalSubmissions.getState().a).toEqual({ busy: false, error: "offline" });

  pruneFailedApprovalSubmissions(() => true);
  expect(approvalSubmissions.getState()).toEqual({});
});

it("drops a reply that lands after the session ended", async () => {
  const reply = Promise.withResolvers<void>();
  const attempt = submitApprovalOnce("a", () => reply.promise);
  runSessionTeardown();
  reply.reject(new Error("late"));
  await attempt;
  expect(approvalSubmissions.getState()).toEqual({});
});

it("locks a whole batch until its release, which leaves other decisions alone", async () => {
  const release = holdApprovalSubmissions(["a", "b"]);
  const work = vi.fn(async () => undefined);
  await submitApprovalOnce("a", work);
  expect(work).not.toHaveBeenCalled();

  const other = Promise.withResolvers<void>();
  const attempt = submitApprovalOnce("c", () => other.promise);
  release();
  expect(Object.keys(approvalSubmissions.getState())).toEqual(["c"]);

  await submitApprovalOnce("a", work);
  expect(work).toHaveBeenCalledOnce();
  other.resolve();
  await attempt;
});

it("ignores a batch release that lands after the session ended", async () => {
  const release = holdApprovalSubmissions(["a"]);
  runSessionTeardown();
  const next = Promise.withResolvers<void>();
  const attempt = submitApprovalOnce("a", () => next.promise);
  release();
  expect(approvalSubmissions.getState().a?.busy).toBe(true);
  next.resolve();
  await attempt;
});

it("preserves an active submitApprovalOnce entry when holdApprovalSubmissions overlaps", async () => {
  const inFlight = Promise.withResolvers<void>();
  const attempt = submitApprovalOnce("a", () => inFlight.promise);

  const release = holdApprovalSubmissions(["a", "b"]);
  expect(approvalSubmissions.getState().a?.busy).toBe(true);
  expect(approvalSubmissions.getState().b?.busy).toBe(true);

  release();
  expect(approvalSubmissions.getState().b).toBeUndefined();
  expect(approvalSubmissions.getState().a?.busy).toBe(true);

  // Releasing the batch did not replace or release submitApprovalOnce's attempt identity.
  const duplicate = vi.fn(async () => undefined);
  await submitApprovalOnce("a", duplicate);
  expect(duplicate).not.toHaveBeenCalled();

  inFlight.reject(new Error("denied"));
  await attempt;
  expect(approvalSubmissions.getState().a).toEqual({ busy: false, error: "denied" });

  // Once settled (busy: false), a later batch hold can lock and release the key cleanly.
  const releaseLater = holdApprovalSubmissions(["a"]);
  expect(approvalSubmissions.getState().a).toEqual({ busy: true, error: null });
  releaseLater();
  expect(approvalSubmissions.getState().a).toBeUndefined();
});
