import { appendGeneratedImageEmbeds } from "@hobotnica/shared/generatedImageMarkdown";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import type { ActiveCodexTurnContext } from "./CodexAdapterV2.types.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexImages = (ctx: CodexSessionContext) => {
  const { imageTurns } = ctx.state;
  const { ops } = ctx;

  const imageTurn = (nativeTurnId: string) => {
    let state = imageTurns.get(nativeTurnId);
    if (state === undefined) {
      state = { running: new Map(), saved: new Map(), pending: false };
      imageTurns.set(nativeTurnId, state);
    }
    return state;
  };

  const emitImageWorkState =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveCodexTurnContext, pending: boolean) {
      const state = imageTurns.get(context.nativeTurnId);
      if (state === undefined || state.pending === pending) return;
      state.pending = pending;
      yield* ops.emitProviderEvent({
        type: "background_work.updated",
        driver: CODEX_PROVIDER,
        providerTurnId: context.providerTurnId,
        pending,
      });
    });

  const clearImageWork = Effect.fn("CodexAdapterV2.clearImageWork")(function* (
    context: ActiveCodexTurnContext,
  ) {
    for (const [id, input] of imageTurns.get(context.nativeTurnId)?.running ?? []) {
      yield* emitImageGenerationItem(
        context,
        {
          type: "imageGeneration",
          id,
          ...input,
          status: "cancelled",
          result: "",
        },
        true,
      );
    }
    yield* emitImageWorkState(context, false);
    imageTurns.delete(context.nativeTurnId);
  });

  const emitImageGenerationItem = Effect.fn("CodexAdapterV2.emitImageGenerationItem")(function* (
    context: ActiveCodexTurnContext,
    item: Extract<CodexSchema.V2ItemCompletedNotification__ThreadItem, { type: "imageGeneration" }>,
    completed: boolean,
  ) {
    const cancelled = completed && item.status === "cancelled";
    const failed = item.status === "failed" || item.failure != null;
    const artifacts = yield* ops.buildDynamicToolArtifacts(context, {
      type: "dynamicToolCall",
      id: item.id,
      namespace: "image_gen",
      tool: "imagegen",
      status: completed ? (failed ? "failed" : "completed") : "inProgress",
      arguments: {
        ...(item.revisedPrompt == null ? {} : { prompt: item.revisedPrompt }),
        ...(item.transparentBackground == null
          ? {}
          : { transparent_background: item.transparentBackground }),
      },
    });
    yield* ops.emitProviderEvent({
      type: "node.updated",
      driver: CODEX_PROVIDER,
      node: { ...artifacts.node, ...(cancelled ? { status: "cancelled" } : {}) },
    });
    yield* ops.emitProviderEvent({
      type: "turn_item.updated",
      driver: CODEX_PROVIDER,
      turnItem: {
        ...artifacts.turnItem,
        title: "Generate image",
        ...(cancelled ? { status: "cancelled" } : {}),
        ...(completed
          ? {
              output: {
                status: item.status,
                ...(item.savedPath == null ? {} : { savedPath: item.savedPath }),
                ...(item.failure == null ? {} : { failure: item.failure }),
              },
            }
          : {}),
      },
    });
  });

  const projectGeneratedImages = Effect.fn("CodexAdapterV2.projectGeneratedImages")(function* (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
  ) {
    const state = imageTurns.get(nativeTurnId);
    const firstImageItemId = state?.saved.keys().next().value;
    if (state === undefined || firstImageItemId === undefined) return;
    const finalAnswer = state.answer;
    const text = appendGeneratedImageEmbeds(finalAnswer?.text ?? "", state.saved.values());
    if (text === (finalAnswer?.text ?? "")) {
      state.saved.clear();
      return;
    }
    const message = {
      id: finalAnswer?.id ?? `generated-image-message:${firstImageItemId}`,
      text,
    };
    state.answer = message;
    const artifacts = yield* ops.buildAgentMessageArtifacts(context, message, true);
    yield* ops.emitProviderEvent({
      type: "node.updated",
      driver: CODEX_PROVIDER,
      node: artifacts.node,
    });
    yield* ops.emitProviderEvent({
      type: "message.updated",
      driver: CODEX_PROVIDER,
      message: artifacts.message,
    });
    yield* ops.emitProviderEvent({
      type: "turn_item.updated",
      driver: CODEX_PROVIDER,
      turnItem: artifacts.turnItem,
    });
    state.saved.clear();
  });

  return {
    imageTurn,
    emitImageWorkState,
    clearImageWork,
    emitImageGenerationItem,
    projectGeneratedImages,
  } satisfies Pick<
    CodexOps,
    | "imageTurn"
    | "emitImageWorkState"
    | "clearImageWork"
    | "emitImageGenerationItem"
    | "projectGeneratedImages"
  >;
};
