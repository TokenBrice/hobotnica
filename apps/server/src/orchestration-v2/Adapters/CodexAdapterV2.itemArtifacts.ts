import {
  providerItemEnvelope,
  providerItemIds,
} from "@hobotnica/provider-core/server/itemEnvelope";
import type { OrchestrationV2ExecutionNode, OrchestrationV2TurnItem } from "@hobotnica/contracts";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import {
  codexMultiFilePatch,
  codexItemStatus,
  projectCodexDynamicToolItem,
  webSearchPatterns,
  type CodexWebSearchItem,
  type CodexDynamicToolItem,
} from "./codexItemProjection.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import { codexNativeItemRef, codexItemPlacement } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexItemArtifacts = (ctx: CodexSessionContext) => {
  const { adapterOptions } = ctx.adapter;
  const { idAllocator, digest } = adapterOptions;
  const { ops } = ctx;

  const buildFileChangeArtifacts = Effect.fn("CodexAdapterV2.buildFileChangeArtifacts")(function* (
    context: ActiveCodexTurnContext,
    item: Extract<CodexSchema.V2ItemCompletedNotification__ThreadItem, { type: "fileChange" }>,
  ) {
    const firstChange = item.changes[0];
    if (firstChange === undefined) {
      return null;
    }

    const updatedAt = yield* DateTime.now;
    const status = codexItemStatus(item.status);
    const completedAt = status.completed ? updatedAt : null;
    const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
      driver: CODEX_PROVIDER,
      nativeItemId: item.id,
    });
    const { ordinal, startedAt } = yield* ops.resolveItemPosition(context, item.id);
    const { node, turnItemFields } = providerItemEnvelope({
      placement: codexItemPlacement(context),
      nodeId,
      turnItemId,
      kind: "tool_call",
      status: status.turnItem,
      nodeStatus: status.node,
      nativeItemRef: codexNativeItemRef(item.id),
      ordinal,
      startedAt,
      completedAt,
      updatedAt,
    });
    const turnItem: OrchestrationV2TurnItem = {
      ...turnItemFields,
      type: "file_change",
      fileName: firstChange.path,
      diffStr:
        item.changes.length > 1 || firstChange.kind.type !== "update"
          ? codexMultiFilePatch(item.changes)
          : firstChange.diff,
      changes: item.changes.map((change) => {
        const movePath = change.kind.type === "update" ? change.kind.move_path : undefined;
        return movePath
          ? { operation: change.kind.type, path: movePath, oldPath: change.path }
          : { operation: change.kind.type, path: change.path };
      }),
    };
    return { node, turnItem };
  });

  const buildWebSearchArtifacts = Effect.fn("CodexAdapterV2.buildWebSearchArtifacts")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly item: CodexWebSearchItem;
      readonly status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
      readonly updatedAt?: DateTime.Utc;
    }) {
      const updatedAt = input.updatedAt ?? (yield* DateTime.now);
      const completedAt = input.status === "running" ? null : updatedAt;
      const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
        driver: CODEX_PROVIDER,
        nativeItemId: input.item.id,
      });
      const { ordinal, startedAt } = yield* ops.resolveItemPosition(input.context, input.item.id);
      const patterns = webSearchPatterns(input.item);
      const { status } = input;
      const { node, turnItemFields } = providerItemEnvelope({
        placement: codexItemPlacement(input.context),
        nodeId,
        turnItemId,
        kind: "tool_call",
        status,
        nativeItemRef: codexNativeItemRef(input.item.id),
        ordinal,
        startedAt,
        completedAt,
        updatedAt,
      });
      const turnItem: OrchestrationV2TurnItem = {
        ...turnItemFields,
        type: "web_search",
        ...(patterns.length === 0 ? {} : { patterns: [...patterns] }),
      };
      return { node, turnItem };
    },
  );

  const buildDynamicToolArtifacts = Effect.fn("CodexAdapterV2.buildDynamicToolArtifacts")(
    function* (context: ActiveCodexTurnContext, item: CodexDynamicToolItem) {
      const updatedAt = yield* DateTime.now;
      const status = codexItemStatus(item.status);
      const completedAt = status.completed ? updatedAt : null;
      const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
        driver: CODEX_PROVIDER,
        nativeItemId: item.id,
      });
      const { ordinal, startedAt } = yield* ops.resolveItemPosition(context, item.id);
      const projection = yield* projectCodexDynamicToolItem(item).pipe(
        Effect.provideService(Digest.Digest, digest),
      );
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        parentNodeId: context.itemParentNodeId,
        rootNodeId: context.rootNodeId,
        kind: "tool_call",
        status: status.node,
        countsForRun: false,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: turnItemId,
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        nodeId,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        parentItemId: null,
        ordinal,
        title: projection.title ?? null,
        startedAt,
        completedAt,
        updatedAt,
        type: "dynamic_tool",
        ...projection,
      };
      return { node, turnItem };
    },
  );

  const emitCompactionItem = Effect.fn("CodexAdapterV2.emitCompactionItem")(function* (
    context: ActiveCodexTurnContext,
    nativeItemId: string,
    status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
    updatedAt: DateTime.Utc,
  ) {
    const { ordinal, startedAt } = yield* ops.resolveItemPosition(context, nativeItemId, updatedAt);
    if (status === "running") context.runningCompactionItemIds.add(nativeItemId);
    else context.runningCompactionItemIds.delete(nativeItemId);
    yield* ops.emitProviderEvent({
      type: "turn_item.updated",
      driver: CODEX_PROVIDER,
      turnItem: {
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId,
        }),
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        nodeId: context.providerNodeId,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(nativeItemId),
        parentItemId: null,
        ordinal,
        type: "compaction",
        driver: CODEX_PROVIDER,
        status,
        title:
          status === "running"
            ? "Compacting context"
            : status === "completed"
              ? "Context compacted"
              : status === "failed"
                ? "Context compaction failed"
                : "Context compaction stopped",
        startedAt,
        completedAt: status === "running" ? null : updatedAt,
        updatedAt,
      },
    });
  });

  return {
    buildFileChangeArtifacts,
    buildWebSearchArtifacts,
    buildDynamicToolArtifacts,
    emitCompactionItem,
  } satisfies Pick<
    CodexOps,
    | "buildFileChangeArtifacts"
    | "buildWebSearchArtifacts"
    | "buildDynamicToolArtifacts"
    | "emitCompactionItem"
  >;
};
