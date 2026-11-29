import { hashToolInput } from "@hobotnica/provider-core/server/McpProviderSessions";
import * as Tool from "effect/ai/Tool";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";

export const workerCallOutcomeUnknown = "server restarted during tool call; outcome unknown";
export const WorkerRetry = Context.Reference("hobotnica/mcp/WorkerToolCalls/WorkerRetry", {
  defaultValue: () => false,
});

export const WorkerToolCallGuard = Context.Reference<
  | ((
      tool: string,
      payload: unknown,
      annotations: Context.Context<never>,
    ) => Effect.Effect<boolean>)
  | undefined
>("hobotnica/mcp/WorkerToolCalls/WorkerToolCallGuard", { defaultValue: () => undefined });

export const isSafeWorkerToolRetry = (annotations: Context.Context<never>) =>
  Context.get(annotations, Tool.Idempotent) &&
  (Context.get(annotations, Tool.Readonly) || !Context.get(annotations, Tool.OpenWorld));

export const makeWorkerToolCallGuard =
  (store: Pick<ServerSecretStore.ServerSecretStore["Service"], "create">) =>
  (namespace: string, runId: string) =>
    Effect.fn("McpWorkerToolCalls.claim")(function* (
      tool: string,
      payload: unknown,
      annotations: Context.Context<never>,
    ) {
      if (isSafeWorkerToolRetry(annotations)) return true;
      const name = `worker-mcp-call-${hashToolInput({ namespace, runId, tool, payload })}`;
      return yield* store.create(name, Buffer.from([1])).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
        Effect.uninterruptible,
      );
    });
