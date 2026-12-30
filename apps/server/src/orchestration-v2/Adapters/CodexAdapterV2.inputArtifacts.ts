import * as DocumentText from "../../provider/DocumentText.ts";
import type { ChatAttachment } from "@hobotnica/contracts";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@hobotnica/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER } from "./codexIdentity.ts";
import { toProtocolError } from "./codexAppServer.ts";
import { codexSkillMentionText } from "./CodexAdapterV2.items.ts";
import type { CodexOps, CodexSessionContext } from "./CodexAdapterV2.session.ts";

export const makeCodexInputArtifacts = (ctx: CodexSessionContext) => {
  const { client, adapterOptions } = ctx.adapter;
  const { serverConfig, fileSystem } = adapterOptions;
  const { additionalContextByThread } = ctx.state;

  // Codex before 0.171 drops client developer messages during compaction but only resends additionalContext
  // when it changes. Restore after turn/completed: items injected mid-turn make the turn sample again.
  const restoreAdditionalContext = Effect.fn("CodexAdapterV2.restoreAdditionalContext")(
    function* (threadId: string) {
      const context = (yield* Ref.get(additionalContextByThread)).get(threadId);
      if (!context) return;
      yield* client.request("thread/inject_items", {
        threadId,
        items: Object.entries(context).map(([key, entry]) =>
          entry.kind === "untrusted"
            ? {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_text",
                    text: ProviderAdapter.formatExternalAppContextBlock({
                      key,
                      text: entry.value,
                      ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
                    }),
                  },
                ],
              }
            : {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
              },
        ),
      });
    },
    Effect.timeout("10 seconds"),
    Effect.catch((cause) =>
      Effect.logWarning("Failed to restore Codex additional context after compaction.", {
        cause,
      }),
    ),
  );

  const resolveCodexAttachment = Effect.fn("CodexAdapterV2.resolveCodexAttachment")(function* (
    attachment: ChatAttachment,
  ) {
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: serverConfig.attachmentsDir,
      attachment,
    });
    if (attachmentPath === null) {
      return yield* toProtocolError(`Invalid attachment id '${attachment.id}'`);
    }
    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CODEX_PROVIDER,
            detail: `Failed to read attachment '${attachment.id}'.`,
            reason: "attachment_unreadable",
            payload: cause,
          }),
      ),
    );
    return {
      type: "image" as const,
      url: `data:${attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    } satisfies CodexSchema.V2TurnStartParams__UserInput;
  });

  const toCodexInput = Effect.fn("CodexAdapterV2.toCodexInput")(function* (
    turnInput: Pick<
      ProviderAdapter.ProviderAdapterV2TurnInput | ProviderAdapter.ProviderAdapterV2SteerInput,
      "message"
    >,
  ) {
    const inputItems: Array<CodexSchema.V2TurnStartParams__UserInput> = [];
    const text = yield* providerMessageTextWithAttachmentPaths({
      text: codexSkillMentionText(turnInput.message.text),
      attachments: turnInput.message.attachments,
      resolveExtractedTextPath: (path) =>
        DocumentText.resolveExtractedTextPath(path).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: serverConfig.attachmentsDir, attachment }),
    });
    if (text.length > 0) {
      inputItems.push({
        type: "text",
        text,
      });
    }
    const attachmentItems = yield* Effect.forEach(
      turnInput.message.attachments.filter(isProviderNativeImageAttachment),
      resolveCodexAttachment,
      { concurrency: 1 },
    );
    inputItems.push(...attachmentItems);
    if (inputItems.length === 0) {
      return yield* toProtocolError("Turn requires non-empty text or attachments.");
    }
    return inputItems;
  });

  return { restoreAdditionalContext, toCodexInput } satisfies Pick<
    CodexOps,
    "restoreAdditionalContext" | "toCodexInput"
  >;
};
