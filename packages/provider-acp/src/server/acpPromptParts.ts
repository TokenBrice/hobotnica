import { SLASH_COMMAND_PATTERN } from "@hobotnica/shared/model";
import type { ChatAttachment } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  hobotnicaAcpPromptWithInstructions,
  type HobotnicaAcpInstructionState,
} from "@hobotnica/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@hobotnica/provider-core/server/runtimeInstructions";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@hobotnica/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  unsentAcpAppContext,
  type AcpAppContextEntry,
  mergeAcpAppContext,
} from "./acpAdapterHelpers.ts";
import { acpInstructionDigest, instructionStateDigest } from "./acpInstructionDelivery.ts";
import type {
  AcpDeliveredInstructions,
  AcpOps,
  AcpSessionContext,
  ActiveAcpTurn,
} from "./acpSession.ts";
import { imageMimeTypeFromBytes } from "./imageMimeType.ts";

export function makeAcpCompactionOps(ctx: AcpSessionContext) {
  const { completedCompactionIds, compactionMarkers, deliveredAppContext, activeTurn } = ctx.state;

  // The next prompt in a compacted session resends T3's instructions and runtime notes.
  // Only root sessions get prompts, so a marker on a child session is never read.
  const markSessionCompacted = Effect.fn("AcpAdapterV2.markSessionCompacted")(function* (
    sessionId: string,
    compactionId?: string,
  ) {
    if (compactionId !== undefined) {
      const key = `${sessionId}\u0000${compactionId}`;
      const alreadyMarked = yield* Ref.modify(
        completedCompactionIds,
        (current): [boolean, Set<string>] =>
          current.has(key) ? [true, current] : [false, new Set(current).add(key)],
      );
      if (alreadyMarked) return;
    }
    yield* Ref.update(compactionMarkers, (current) => new Map(current).set(sessionId, Symbol()));
    yield* Ref.update(deliveredAppContext, (current) => {
      if (!current.has(sessionId)) return current;
      const updated = new Map(current);
      updated.delete(sessionId);
      return updated;
    });
    const currentTurn = yield* Ref.get(activeTurn);
    if (currentTurn !== null && currentTurn.nativeThreadId === sessionId) {
      currentTurn.appContextOffered = undefined;
      currentTurn.appContextCommittedSequence.clear();
    }
  });
  return { markSessionCompacted } satisfies Pick<AcpOps, "markSessionCompacted">;
}

export function makeAcpPromptPartsOps(ctx: AcpSessionContext) {
  const { host, driver, fileSystem, flavor, mcpSessions, pooled, isWindows } = ctx.adapter;
  const { activeSessionSetup, deliveredInstructions, compactionMarkers, deliveredAppContext } =
    ctx.state;

  let hashedRuntimeInstructions = { text: "", digest: "" };
  const runtimeInstructionDigest = (text: string) => {
    if (hashedRuntimeInstructions.text !== text) {
      hashedRuntimeInstructions = { text, digest: acpInstructionDigest(text) };
    }
    return hashedRuntimeInstructions.digest;
  };

  const imageAttachmentBlocks = Effect.fnUntraced(function* (
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    const blocks: Array<EffectAcpSchema.ContentBlock> = [];
    for (const attachment of attachments.filter(isProviderNativeImageAttachment)) {
      const path = host.resolveAttachmentPath(attachment as ChatAttachment);
      if (path === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: `Invalid attachment id '${attachment.id}'`,
        });
      }
      const bytes = yield* fileSystem.readFile(path).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Failed to read attachment '${attachment.id}'`,
              reason: "attachment_unreadable",
              payload: cause,
            }),
        ),
      );
      blocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
      });
    }
    return blocks;
  });

  const promptAttachmentBlocks = Effect.fnUntraced(function* (
    messageText: string,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    // Without image prompts the saved path already in the message text is how the agent
    // reaches the image; a flavor's own builder checks the capabilities it is handed.
    if (!flavor.buildAttachmentPrompt) {
      return ctx.cell.negotiated.supportsImagePrompts
        ? yield* imageAttachmentBlocks(attachments)
        : [];
    }
    const setup = yield* Ref.get(activeSessionSetup);
    return yield* flavor
      .buildAttachmentPrompt({
        text: messageText,
        attachments,
        resolveAttachmentPath: host.resolveAttachmentPath,
        promptCapabilities: setup?.initializeResult.agentCapabilities?.promptCapabilities,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Failed to build ACP attachment prompt",
              payload: cause,
            }),
        ),
      );
  });

  const resolvePromptParts = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    sessionId: string,
  ) {
    const mcpSession = yield* mcpSessions.read(turnInput.threadId);
    const sessionSetup = yield* Ref.get(activeSessionSetup);
    const mcpCapabilities = sessionSetup?.initializeResult.agentCapabilities?.mcpCapabilities;
    // The transport the session setup actually sent: a startup that fell back from HTTP MCP
    // attached the stdio bridge, which needs the shell fallback notes.
    const mcpTransport = yield* ctx.cell.runtime.mcpTransport ?? Effect.undefined;
    const usesHttp =
      pooled ||
      (flavor.mcpOverHttp === true &&
        (mcpTransport === undefined
          ? mcpCapabilities?.http === true && mcpCapabilities.acp !== true
          : mcpTransport === "http"));
    const readOnly = turnInput.runtimePolicy.workspaceAccess === "read_only";
    const subagent =
      turnInput.appThread.lineage.relationshipToParent === "subagent" ||
      turnInput.appThread.delegatedFrom != null;
    const { chiefOfStaffScope } = turnInput.appThread;
    const instructionState = {
      readOnly,
      subagent,
      ...(chiefOfStaffScope === undefined ? {} : { chiefOfStaffScope }),
      interactionMode: turnInput.runtimePolicy.interactionMode,
      hasHobotnicaMcp: mcpSession !== undefined,
      browserToolsAvailable: mcpSession?.browserToolsAvailable === true,
      mcpFallback: usesHttp ? "none" : isWindows ? "powershell" : "shell",
      proxiesHobotnicaMcp: flavor.mcpToolExposure === "deferred-proxy",
    } satisfies HobotnicaAcpInstructionState;
    const userText = turnInput.message.text;
    const messageText = yield* providerMessageTextWithAttachmentPaths({
      text: userText,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: host.resolveAttachmentPath,
      resolveExtractedTextPath: host.resolveExtractedTextPath,
    });
    const isNativeSlashCommand = SLASH_COMMAND_PATTERN.test(userText.trimStart());
    const attachmentBlocks = yield* promptAttachmentBlocks(
      messageText,
      turnInput.message.attachments,
    );
    // Read delivery state after the awaits above, so a compaction that lands
    // while the prompt is prepared still resends the notes in this prompt.
    yield* ctx.ops.restoreDeliveredInstructions(sessionId, turnInput.providerThread);
    const delivered = (yield* Ref.get(deliveredInstructions)).get(sessionId);
    const instructionsDigest = instructionStateDigest(instructionState);
    const hasInstructions =
      delivered?.instructions?.landed === true &&
      delivered.instructions.digest === instructionsDigest;
    const compactionMarker = (yield* Ref.get(compactionMarkers)).get(sessionId);
    const deliveredContext = (yield* Ref.get(deliveredAppContext)).get(sessionId);
    const appContextEntries = unsentAcpAppContext(
      turnInput.appContext,
      deliveredContext,
      isNativeSlashCommand,
    );
    const text = isNativeSlashCommand
      ? messageText
      : hobotnicaAcpPromptWithInstructions({
          prompt: messageText,
          state: instructionState,
          ...(!hasInstructions || compactionMarker !== undefined
            ? {}
            : { previousState: instructionState }),
        });
    const baseRuntimeInfoInput = {
      harness: flavor.runtimeHarness ?? driver,
      model: turnInput.modelSelection.model,
      pullRequestLinking: mcpSession !== undefined,
      forge: mcpSession?.forge,
      subagent,
    };
    const workspaceContext = turnInput.runtimePolicy.workspaceContext;
    const setupContext = workspaceContext?.setupScript === undefined ? undefined : workspaceContext;
    const workspacePolicy = {
      cwd: turnInput.runtimePolicy.cwd,
      workspace: turnInput.runtimePolicy.workspace,
      ...(readOnly ? { workspaceAccess: "read_only" as const } : {}),
    };
    const steadyRuntimeInfo = buildRuntimeInstructions({
      ...baseRuntimeInfoInput,
      runtimePolicy: {
        ...workspacePolicy,
        ...(setupContext === undefined ? {} : { workspaceContext: setupContext }),
      },
    });
    const runtimeInfo =
      turnInput.providerTurnOrdinal === 1 && workspaceContext !== undefined
        ? buildRuntimeInstructions({
            ...baseRuntimeInfoInput,
            runtimePolicy: {
              ...workspacePolicy,
              workspaceContext,
            },
          })
        : steadyRuntimeInfo;
    const nativeRules = flavor.sessionInstructions;
    const appendNativeRules =
      nativeRules !== undefined &&
      !(sessionSetup !== null && nativeRules.appendsSystemPrompt(sessionSetup.initializeResult));
    const steadyRuntimeInstructions = appendNativeRules
      ? `${steadyRuntimeInfo}\n\n${nativeRules.text}`
      : steadyRuntimeInfo;
    const runtimeInstructions = appendNativeRules
      ? `${runtimeInfo}\n\n${nativeRules.text}`
      : runtimeInfo;
    const runtimeInstructionsDigest = runtimeInstructionDigest(steadyRuntimeInstructions);
    // The agent keeps its own history, so resend only after compaction or when the steady text changes.
    const sendRuntimeInstructions =
      !isNativeSlashCommand &&
      (compactionMarker !== undefined ||
        delivered?.runtimeInstructions?.landed !== true ||
        delivered.runtimeInstructions.digest !== runtimeInstructionsDigest);
    const promptText = flavor.buildAttachmentPrompt ? text.trim() : text;
    const prompt: Array<EffectAcpSchema.ContentBlock> =
      promptText.length > 0 ? [{ type: "text", text: promptText }] : [];
    prompt.push(...attachmentBlocks);
    if (prompt.length === 0) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: "ACP turn requires non-empty text or attachments",
      });
    }
    if (appContextEntries.length > 0) {
      prompt.unshift(
        ...appContextEntries.map((entry) => ({
          type: "text" as const,
          text: ProviderAdapter.formatExternalAppContextBlock(entry),
        })),
      );
    }
    if (sendRuntimeInstructions) {
      prompt.push({ type: "text", text: runtimeInstructions });
    }
    const sentInstructions: AcpDeliveredInstructions = {
      ...(text === messageText
        ? {}
        : { instructions: { digest: instructionsDigest, landed: false } }),
      ...(sendRuntimeInstructions
        ? { runtimeInstructions: { digest: runtimeInstructionsDigest, landed: false } }
        : {}),
    };
    yield* Ref.update(deliveredInstructions, (current) =>
      new Map(current).set(sessionId, { ...current.get(sessionId), ...sentInstructions }),
    );
    return {
      prompt,
      sentInstructions,
      appContextEntries,
      compactionMarker,
    };
  });

  const commitAcpAppContext = Effect.fnUntraced(function* (input: {
    readonly context: ActiveAcpTurn;
    readonly entries: ReadonlyArray<AcpAppContextEntry>;
    readonly compactionMarker: symbol | undefined;
    readonly sequence: number;
  }) {
    if (input.entries.length === 0) return;
    if (
      (yield* Ref.get(compactionMarkers)).get(input.context.nativeThreadId) !==
      input.compactionMarker
    ) {
      return;
    }
    const freshEntries = input.entries.filter(
      (entry) => (input.context.appContextCommittedSequence.get(entry.key) ?? 0) < input.sequence,
    );
    if (freshEntries.length === 0) return;
    for (const entry of freshEntries) {
      input.context.appContextCommittedSequence.set(entry.key, input.sequence);
    }
    yield* Ref.update(deliveredAppContext, (current) => {
      const updated = new Map(current);
      updated.set(
        input.context.nativeThreadId,
        mergeAcpAppContext(current.get(input.context.nativeThreadId), freshEntries),
      );
      return updated;
    });
  });
  return {
    imageAttachmentBlocks,
    promptAttachmentBlocks,
    resolvePromptParts,
    commitAcpAppContext,
  } satisfies Pick<
    AcpOps,
    | "imageAttachmentBlocks"
    | "promptAttachmentBlocks"
    | "resolvePromptParts"
    | "commitAcpAppContext"
  >;
}
