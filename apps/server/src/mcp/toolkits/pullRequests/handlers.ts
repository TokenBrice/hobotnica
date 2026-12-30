import type { ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PullRequestMcpService from "../../PullRequestMcpService.ts";
import { PullRequestsToolkit } from "./tools.ts";

const writesThread = <
  P extends { readonly threadId?: ThreadId | undefined },
  A,
  E,
  R,
  const O extends McpToolAccess.AccessOptions | undefined = undefined,
>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: O,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle, options);

const make = Effect.gen(function* () {
  const service = yield* PullRequestMcpService.PullRequestMcpService;
  return {
    link_pull_request: writesThread(service.link),
    unlink_pull_request: writesThread(service.unlink),
    list_thread_pull_requests: McpToolAccess.reads(service.listThread),
    watch_pull_request: writesThread(service.watch, { allowSubagents: false }),
    pull_request_read: McpToolAccess.readsAsCaller(service.read),
    pull_request_list: McpToolAccess.readsAsCaller(service.list),
    pull_request_create: McpToolAccess.writesWithCapability(service.create),
    pull_request_update: McpToolAccess.writesWithCapability(service.update),
    pull_request_respond: McpToolAccess.writesWithCapability(service.respond),
    pull_request_review: McpToolAccess.writesWithCapability(service.review),
    pull_request_merge: McpToolAccess.writesWithCapability(service.merge),
    ci_logs: McpToolAccess.readsAsCaller(service.ciLogs),
    ci_rerun: McpToolAccess.writesWithCapability(service.ciRerun),
  } satisfies McpToolAccess.Handlers<typeof PullRequestsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(PullRequestsToolkit, make);
