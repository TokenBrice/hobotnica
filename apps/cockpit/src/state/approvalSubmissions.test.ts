import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  approvalSubmissions,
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
