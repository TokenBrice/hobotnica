import * as Effect from "effect/Effect";
import { GitCommandError } from "@hobotnica/contracts";
import type { GitVcsDriver } from "./GitVcsDriver.ts";

export const pushVerifiedHead = Effect.fn("GitVcsDriver.pushVerifiedHead")(function* (
  execute: GitVcsDriver["Service"]["execute"],
  cwd: string,
  remote: string,
  branch: string,
  head: string,
) {
  const operation = "GitVcsDriver.pushVerifiedHead";
  const fail = (detail: string) =>
    new GitCommandError({ operation, command: "git push", cwd, detail });
  const urls = yield* execute({
    operation,
    cwd,
    args: ["remote", "get-url", "--push", "--all", "--", remote],
  });
  const url = urls.stdout.replace(/\n$/, "");
  if (urls.stdoutTruncated || url.length === 0 || url.includes("\n")) {
    return yield* fail("Protected pushes require exactly one remote push URL.");
  }
  const ref = `refs/heads/${branch}`;
  const observed = yield* execute({
    operation,
    cwd,
    args: ["ls-remote", "--refs", "--", url, ref],
  });
  const line = observed.stdout.trimEnd();
  const [oid, observedRef] = line.split("\t");
  if (
    observed.stdoutTruncated ||
    (line !== "" && (observedRef !== ref || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid ?? "")))
  ) {
    return yield* fail("Could not read the remote branch before publishing the verified commit.");
  }
  if (oid && oid !== head) {
    const fastForward = yield* execute({
      operation,
      cwd,
      args: ["merge-base", "--is-ancestor", oid, head],
      allowNonZeroExit: true,
    });
    if (fastForward.exitCode !== 0) {
      return yield* fail("The verified commit does not fast-forward the remote branch.");
    }
  }
  return yield* execute({
    operation,
    cwd,
    args: [
      "push",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=${ref}:${oid ?? ""}`,
      "--",
      remote,
      `${head}:${ref}`,
    ],
    timeoutMs: null,
    pushes: true,
  });
});
