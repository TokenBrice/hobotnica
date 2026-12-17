import {
  providerItemEnvelope,
  providerItemIds,
} from "@hobotnica/provider-core/server/itemEnvelope";
import type { OrchestrationV2TurnItem } from "@hobotnica/contracts";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { toProtocolError } from "./codexAppServer.ts";
import { codexItemStatus, type CodexDynamicToolItem } from "./codexItemProjection.ts";
import type {
  ActiveCodexTurnContext,
  TrackedRunningCommandItem,
  LateCommandRoute,
} from "./CodexAdapterV2.types.ts";
import { isCodexThreadNotFoundError } from "./CodexAdapterV2.failures.ts";
import {
  decodeCodexBackgroundTerminalTerminateResponse,
  decodeCodexBackgroundTerminalsListResponse,
  type CodexBackgroundTerminalsListPage,
} from "./CodexAdapterV2.protocol.ts";
import {
  codexNativeItemRef,
  isPersistentCodexDynamicTool,
  codexItemPlacement,
} from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexCommands = (ctx: CodexSessionContext) => {
  const { client, adapterOptions } = ctx.adapter;
  const { idAllocator, continuationRequests } = adapterOptions;
  const {
    runningCommandItemsByTurn,
    runningDynamicToolsByTurn,
    pendingMcpAppCaptures,
    imageTurns,
    unknownOutcomeCommandItemsByTurn,
    settledTurns,
    offeredContinuationItemsByTurn,
    completedFinalAnswerTextsByTurn,
    finalAnswerItemIdsByTurn,
    turnTerminalizationPermit,
    interruptingNativeTurns,
  } = ctx.state;
  const { ops } = ctx;

  const trackRunningCommandItem = (nativeTurnId: string, item: TrackedRunningCommandItem) =>
    Ref.update(runningCommandItemsByTurn, (current) => {
      const updated = new Map(current);
      const items = new Map(updated.get(nativeTurnId) ?? []);
      items.set(item.id, item);
      updated.set(nativeTurnId, items);
      return updated;
    });

  const clearRunningCommandItem = (nativeTurnId: string, nativeItemId: string) =>
    Ref.modify(runningCommandItemsByTurn, (current) => {
      const items = current.get(nativeTurnId);
      if (items === undefined || !items.has(nativeItemId)) {
        return [items === undefined || items.size === 0, current] as const;
      }
      const remaining = new Map(items);
      remaining.delete(nativeItemId);
      const updated = new Map(current);
      if (remaining.size === 0) {
        updated.delete(nativeTurnId);
      } else {
        updated.set(nativeTurnId, remaining);
      }
      return [remaining.size === 0, updated] as const;
    });

  const trackRunningDynamicTool = (nativeTurnId: string, item: CodexDynamicToolItem) =>
    Ref.update(runningDynamicToolsByTurn, (current) => {
      const updated = new Map(current);
      const items = new Map(updated.get(nativeTurnId) ?? []);
      items.set(item.id, item);
      updated.set(nativeTurnId, items);
      return updated;
    });

  const clearRunningDynamicTool = (nativeTurnId: string, nativeItemId: string) =>
    Ref.update(runningDynamicToolsByTurn, (current) => {
      const items = current.get(nativeTurnId);
      if (items === undefined || !items.has(nativeItemId)) {
        return current;
      }
      const remaining = new Map(items);
      remaining.delete(nativeItemId);
      const updated = new Map(current);
      if (remaining.size === 0) {
        updated.delete(nativeTurnId);
      } else {
        updated.set(nativeTurnId, remaining);
      }
      return updated;
    });

  const turnHasRetainedBackgroundWork =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeTurnId: string) {
      const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
      if (commands !== undefined && commands.size > 0) {
        return true;
      }
      if ((yield* Ref.get(pendingMcpAppCaptures)).has(nativeTurnId)) {
        return true;
      }
      const images = imageTurns.get(nativeTurnId);
      if (images !== undefined && (images.running.size > 0 || images.saved.size > 0)) {
        return true;
      }
      const tools = (yield* Ref.get(runningDynamicToolsByTurn)).get(nativeTurnId);
      if (tools === undefined) {
        return false;
      }
      for (const item of tools.values()) {
        if (isPersistentCodexDynamicTool(item)) {
          return true;
        }
      }
      return false;
    });

  const releaseSettledTurnIfIdle =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeTurnId: string) {
      if (yield* turnHasRetainedBackgroundWork(nativeTurnId)) {
        return;
      }
      yield* Ref.update(settledTurns, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
      yield* Ref.update(offeredContinuationItemsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
      yield* Ref.update(completedFinalAnswerTextsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
      imageTurns.delete(nativeTurnId);
      yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
    });

  /**
   * When a turn is interrupted or failed, Codex often leaves commandExecution
   * items mid-flight (no item/completed). Emit terminal turn items before
   * turn.terminal so the projection never keeps a forever-running command card.
   */
  const terminalizeRunningCommandItems = Effect.fn("CodexAdapterV2.terminalizeRunningCommandItems")(
    function* (
      context: ActiveCodexTurnContext,
      nativeTurnId: string,
      status: "interrupted" | "failed" | "cancelled",
      completedAt: DateTime.Utc,
      only?: ReadonlySet<string>,
    ) {
      const items = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
      if (items === undefined || items.size === 0) {
        return;
      }
      for (const tracked of items.values()) {
        if (only !== undefined && !only.has(tracked.id)) continue;
        const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
          driver: CODEX_PROVIDER,
          nativeItemId: tracked.id,
        });
        const { ordinal, startedAt } = yield* ops.resolveItemPosition(context, tracked.id);
        const { node, turnItemFields } = providerItemEnvelope({
          placement: codexItemPlacement(context),
          nodeId,
          turnItemId,
          kind: "tool_call",
          status,
          nativeItemRef: codexNativeItemRef(tracked.id),
          ordinal,
          startedAt,
          completedAt,
          updatedAt: completedAt,
        });
        const turnItem: OrchestrationV2TurnItem = {
          ...turnItemFields,
          type: "command_execution",
          input: tracked.command,
          ...(tracked.aggregatedOutput === undefined ? {} : { output: tracked.aggregatedOutput }),
        };
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node,
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem,
        });
      }
    },
  );

  const terminateBackgroundTerminal = Effect.fn("CodexAdapterV2.terminateBackgroundTerminal")(
    function* (nativeThreadId: string, processId: string) {
      const response = yield* client.raw
        .request("thread/backgroundTerminals/terminate", {
          threadId: nativeThreadId,
          processId,
        })
        .pipe(
          Effect.catchTags({
            CodexAppServerProcessExitedError: () => Effect.succeed({ terminated: true }),
            CodexAppServerInputStreamEndedError: () => Effect.succeed({ terminated: true }),
            // Unloading kills terminals, so "thread not found" means nothing remains to stop.
            CodexAppServerRequestError: (error) =>
              isCodexThreadNotFoundError(error)
                ? Effect.succeed({ terminated: true })
                : Effect.fail(error),
          }),
        );
      const result = yield* decodeCodexBackgroundTerminalTerminateResponse(response);
      if (result.terminated) return;
      let cursor: string | null = null;
      while (true) {
        const response: unknown = yield* client.raw.request("thread/backgroundTerminals/list", {
          threadId: nativeThreadId,
          ...(cursor === null ? {} : { cursor }),
        });
        const page: CodexBackgroundTerminalsListPage =
          yield* decodeCodexBackgroundTerminalsListResponse(response);
        if (page.data.some((terminal) => terminal.processId === processId)) {
          return yield* toProtocolError(
            `Codex background terminal ${processId} remained active after termination.`,
          );
        }
        if (page.nextCursor === null) return;
        cursor = page.nextCursor;
      }
    },
    Effect.timeout("10 seconds"),
  );

  /**
   * Codex can end a turn without item/completed for a command whose shell already
   * exited (openai/codex#53488). Only a live background terminal keeps a command
   * running past its turn; the rest settle as cancelled since their result is unknown.
   */
  const settleExitedCommandItems = Effect.fn("CodexAdapterV2.settleExitedCommandItems")(
    function* (nativeThreadId: string, nativeTurnId: string) {
      const liveProcessIds = new Set<string>();
      let cursor: string | null = null;
      while (true) {
        const response: unknown = yield* client.raw.request("thread/backgroundTerminals/list", {
          threadId: nativeThreadId,
          ...(cursor === null ? {} : { cursor }),
        });
        const page: CodexBackgroundTerminalsListPage =
          yield* decodeCodexBackgroundTerminalsListResponse(response);
        for (const terminal of page.data) liveProcessIds.add(terminal.processId);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      yield* turnTerminalizationPermit.withPermits(1)(
        Effect.gen(function* () {
          const context = (yield* Ref.get(settledTurns)).get(nativeTurnId);
          const items = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
          if (context === undefined || items === undefined) return;
          if ((yield* Ref.get(interruptingNativeTurns)).has(nativeTurnId)) return;
          // A command whose process id Codex never sent may own any terminal no tracked command claims.
          const claimed = new Set<string>();
          for (const tracked of (yield* Ref.get(runningCommandItemsByTurn)).values()) {
            for (const item of tracked.values()) {
              if (item.processId !== undefined) claimed.add(item.processId);
            }
          }
          const unclaimedLive = [...liveProcessIds].some((id) => !claimed.has(id));
          const exited = new Set<string>();
          for (const item of items.values()) {
            if (
              item.processId === undefined ? !unclaimedLive : !liveProcessIds.has(item.processId)
            ) {
              exited.add(item.id);
            }
          }
          if (exited.size === 0) return;
          yield* terminalizeRunningCommandItems(
            context,
            nativeTurnId,
            "cancelled",
            yield* DateTime.now,
            exited,
          );
          const routes =
            unknownOutcomeCommandItemsByTurn.get(nativeTurnId) ??
            new Map<string, LateCommandRoute>();
          const placement = {
            ...codexItemPlacement(context),
            providerThreadId: context.providerThread.id,
          };
          for (const itemId of exited) {
            routes.set(itemId, {
              nativeThreadId,
              placement,
              root: context.subagent === null,
              ...(yield* ops.resolveItemPosition(context, itemId)),
            });
            yield* clearRunningCommandItem(nativeTurnId, itemId);
          }
          unknownOutcomeCommandItemsByTurn.set(nativeTurnId, routes);
          yield* releaseSettledTurnIfIdle(nativeTurnId);
        }),
      );
    },
    Effect.timeout("10 seconds"),
    // Older Codex builds lack the list method; their commands keep today's behaviour.
    Effect.catch((cause) =>
      Effect.logWarning("orchestration-v2.codex-exited-command-settle-failed", { cause }),
    ),
  );

  /**
   * Yielded exec cells can start MCP / dynamic tools that never receive
   * item/completed when functions.wait terminates the cell. Persistent tools
   * can outlive the root turn and must stay running.
   */
  const terminalizeRunningDynamicTools = Effect.fn("CodexAdapterV2.terminalizeRunningDynamicTools")(
    function* (
      context: ActiveCodexTurnContext,
      nativeTurnId: string,
      status: "cancelled" | "interrupted" | "failed",
      completedAt: DateTime.Utc,
      includePersistent: boolean,
    ) {
      const items = (yield* Ref.get(runningDynamicToolsByTurn)).get(nativeTurnId);
      if (items === undefined || items.size === 0) {
        return;
      }
      for (const tracked of items.values()) {
        if (!includePersistent && isPersistentCodexDynamicTool(tracked)) {
          continue;
        }
        const artifacts = yield* ops.buildDynamicToolArtifacts(context, tracked);
        yield* ops.emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: {
            ...artifacts.node,
            status,
            completedAt,
          },
        });
        yield* ops.emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: {
            ...artifacts.turnItem,
            status,
            completedAt,
            updatedAt: completedAt,
          },
        });
      }
      yield* Ref.update(runningDynamicToolsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const remaining = new Map(current.get(nativeTurnId) ?? []);
        for (const tracked of remaining.values()) {
          if (includePersistent || !isPersistentCodexDynamicTool(tracked)) {
            remaining.delete(tracked.id);
          }
        }
        const updated = new Map(current);
        if (remaining.size === 0) {
          updated.delete(nativeTurnId);
        } else {
          updated.set(nativeTurnId, remaining);
        }
        return updated;
      });
    },
  );

  const buildCommandExecutionArtifacts = Effect.fn("CodexAdapterV2.buildCommandExecutionArtifacts")(
    function* (
      context: ActiveCodexTurnContext | LateCommandRoute,
      item: Extract<
        | CodexSchema.V2ItemStartedNotification__ThreadItem
        | CodexSchema.V2ItemCompletedNotification__ThreadItem,
        { type: "commandExecution" }
      >,
    ) {
      const updatedAt = yield* DateTime.now;
      const status = codexItemStatus(item.status);
      const completedAt = status.completed ? updatedAt : null;
      const { nodeId, turnItemId } = providerItemIds(idAllocator.derive, {
        driver: CODEX_PROVIDER,
        nativeItemId: item.id,
      });
      const { ordinal, startedAt } =
        "placement" in context ? context : yield* ops.resolveItemPosition(context, item.id);
      const { node, turnItemFields } = providerItemEnvelope({
        placement: "placement" in context ? context.placement : codexItemPlacement(context),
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
        type: "command_execution",
        input: item.command,
        ...(item.aggregatedOutput === null || item.aggregatedOutput === undefined
          ? {}
          : { output: item.aggregatedOutput }),
        ...(item.exitCode === null || item.exitCode === undefined
          ? {}
          : { exitCode: item.exitCode }),
        // Matches the continuation offered when it completes after the turn.
        ...(("placement" in context ? context.root : context.subagent === null) &&
        continuationRequests !== undefined
          ? { completionWake: "always" as const }
          : {}),
      };
      return { node, turnItem };
    },
  );

  return {
    trackRunningCommandItem,
    clearRunningCommandItem,
    trackRunningDynamicTool,
    clearRunningDynamicTool,
    turnHasRetainedBackgroundWork,
    releaseSettledTurnIfIdle,
    terminalizeRunningCommandItems,
    terminateBackgroundTerminal,
    settleExitedCommandItems,
    terminalizeRunningDynamicTools,
    buildCommandExecutionArtifacts,
  } satisfies Pick<
    CodexOps,
    | "trackRunningCommandItem"
    | "clearRunningCommandItem"
    | "trackRunningDynamicTool"
    | "clearRunningDynamicTool"
    | "turnHasRetainedBackgroundWork"
    | "releaseSettledTurnIfIdle"
    | "terminalizeRunningCommandItems"
    | "terminateBackgroundTerminal"
    | "settleExitedCommandItems"
    | "terminalizeRunningDynamicTools"
    | "buildCommandExecutionArtifacts"
  >;
};
