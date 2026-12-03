import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChatAttachmentId,
  type ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
  MessageId,
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { attachmentRelativePath } from "../../attachmentStore.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import { CLAUDE_DEFAULT_INSTANCE_ID, CLAUDE_PROVIDER } from "./claudeIdentity.ts";
import { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import {
  DEFAULT_CLAUDE_SETTINGS,
  CLAUDE_TEST_MODEL_SELECTION,
  CLAUDE_TEST_RUNTIME_POLICY,
  makeClaudeTestTurnInput,
  encodeJsonString,
  WAKE_NATIVE_SESSION,
  claudeSdkFrame,
  makeResultFrame,
  makeWakeHarnessWithOptions,
  makeWakeHarness,
} from "./ClaudeAdapterV2.testkit.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof ClaudeSdk>();
  return { ...sdk, query: vi.fn(sdk.query), resolveSettings: vi.fn() };
});

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

describe("ClaudeAdapterV2 attachments", () => {
  it.effect.each([
    ...[
      "retained-images",
      "retained-text",
      "same-message-images",
      "retained-documents",
      "later-images",
      "partial-images",
      "cancelled-send",
      "cancelled-steer",
    ].map((budget) => ({
      name: budget,
      prompt: "Read this PDF.",
      expectedText: "Read this PDF.",
      command: undefined,
      ultrathink: false,
      resumed: false,
      budget,
    })),
    {
      name: "ordinary text",
      prompt: "What’s in this image?",
      expectedText: "Ultrathink:\nWhat’s in this image?",
      command: undefined,
      ultrathink: true,
      resumed: false,
      budget: "none",
    },
    {
      name: "mid-sentence skill",
      prompt: "please $implement fixes\n\nThen report the result",
      expectedText: "Ultrathink:\nplease /implement fixes\n\nThen report the result",
      command: "/implement fixes\n\nThen report the result",
      ultrathink: true,
      resumed: false,
      budget: "none",
    },
    {
      name: "prompt-leading skill",
      prompt: "$implement fixes",
      expectedText: "/implement fixes",
      command: undefined,
      ultrathink: false,
      resumed: false,
      budget: "none",
    },
    {
      name: "resumed history without persisted counters",
      prompt: "Inspect this file",
      expectedText: "Ultrathink:\nInspect this file",
      command: undefined,
      ultrathink: true,
      resumed: true,
      budget: "none",
    },
  ])(
    "preserves $name with native PDFs, images, and paths on sends and steering",
    ({ prompt, expectedText, command, ultrathink, resumed, budget }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const claudeHome = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-skills-home-",
        });
        yield* fileSystem.makeDirectory(path.join(claudeHome, "skills", "implement"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(claudeHome, "skills", "implement", "SKILL.md"),
          "---\ndescription: Implement the requested change\n---\nImplement it.\n",
        );
        const modelSelection = {
          ...CLAUDE_TEST_MODEL_SELECTION,
          options: ultrathink ? CLAUDE_TEST_MODEL_SELECTION.options : [],
        };
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-v2-attachments-",
        });
        const offeredMessages: Array<SDKUserMessage> = [];
        let failOpen = false;
        let failOffer = false;
        let cancelAfterQueue = false;
        const queued = yield* Deferred.make<void>();
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
          settings: { ...DEFAULT_CLAUDE_SETTINGS, homePath: claudeHome },
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-thread-claude-attachments"),
            open: () =>
              Effect.gen(function* () {
                if (failOpen) {
                  failOpen = false;
                  return yield* new ClaudeAgentSdkQueryRunnerError({
                    method: "open",
                    cause: "rejected open",
                  });
                }
                const messages = yield* Queue.unbounded<SDKMessage>();
                return {
                  messages: Stream.fromQueue(messages),
                  offer: (message, onQueued) =>
                    Effect.suspend(() => {
                      if (failOffer) {
                        failOffer = false;
                        return Effect.fail(
                          new ClaudeAgentSdkQueryRunnerError({
                            method: "offer",
                            cause: "rejected offer",
                          }),
                        );
                      }
                      return Effect.sync(() => {
                        offeredMessages.push(message);
                        onQueued?.();
                      }).pipe(
                        Effect.andThen(() =>
                          cancelAfterQueue
                            ? Deferred.succeed(queued, undefined).pipe(Effect.andThen(Effect.never))
                            : Effect.void,
                        ),
                      );
                    }),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.shutdown(messages),
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-attachments");
        const providerSessionId = ProviderSessionId.make("provider-session-claude-attachments");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const attachment = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(
            "thread-claude-attachments-12345678-1234-1234-1234-123456789abc",
          ),
          name: "diagram.png",
          mimeType: "image/png",
          sizeBytes: 4,
        });
        const document = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make(
            "thread-claude-attachments-abcdefab-1234-1234-1234-123456789abc",
          ),
          name: "requirements.pdf",
          mimeType: "application/pdf",
          sizeBytes: 4,
        });
        yield* fileSystem.writeFile(
          path.join(attachmentsDir, attachmentRelativePath(attachment)!),
          Uint8Array.from([1, 2, 3, 4]),
        );
        const pdfBytes = Buffer.from(
          "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF",
        );
        yield* fileSystem.writeFile(
          path.join(attachmentsDir, attachmentRelativePath(document)!),
          pdfBytes,
        );
        const attemptId = RunAttemptId.make("attempt-claude-attachments");
        const now = yield* DateTime.now;

        const turnInput = {
          ...makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId,
            modelSelection,
            text: prompt,
            attachments: resumed ? [attachment] : [attachment, document],
          }),
          nativeThreadHasTurns: resumed,
        };
        if (budget === "cancelled-send" || budget === "cancelled-steer") {
          const documentPath = path.join(attachmentsDir, attachmentRelativePath(document)!);
          const pages = Buffer.from(
            `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 60 >> endobj\n${Array.from({ length: 60 }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n")}\n`,
          );
          yield* fileSystem.writeFile(
            documentPath,
            Buffer.concat([
              pages,
              Buffer.alloc(19 * 1024 * 1024 - pages.length - 5, 32),
              Buffer.from("%%EOF"),
            ]),
          );
          const message = { ...turnInput.message, attachments: [document] };
          if (budget === "cancelled-steer") {
            yield* runtime.startTurn({ ...turnInput, message: { ...message, attachments: [] } });
          }
          const deliver =
            budget === "cancelled-send"
              ? runtime.startTurn({ ...turnInput, message })
              : runtime.steerTurn({
                  threadId,
                  runId: turnInput.runId,
                  providerThread,
                  providerTurnId: idAllocator.derive.providerTurn({
                    driver: CLAUDE_PROVIDER,
                    nativeTurnId: `turn:${attemptId}`,
                  }),
                  message,
                });
          cancelAfterQueue = true;
          const delivering = yield* deliver.pipe(Effect.forkChild);
          yield* Deferred.await(queued);
          yield* Fiber.interrupt(delivering);
          const delivered = offeredMessages.at(-1)!.message.content;
          assert.include(JSON.stringify(delivered), '"type":"document"');
          cancelAfterQueue = false;
          if (budget === "cancelled-send") {
            yield* runtime.interruptTurn({
              providerThread,
              providerTurnId: idAllocator.derive.providerTurn({
                driver: CLAUDE_PROVIDER,
                nativeTurnId: `turn:${attemptId}`,
              }),
            });
          }
          yield* deliver;
          const retried = offeredMessages.at(-1)!.message.content;
          assert.notInclude(JSON.stringify(retried), '"type":"document"');
          assert.include(JSON.stringify(retried), JSON.stringify(documentPath).slice(1, -1));
          assert.isBelow(Buffer.byteLength(JSON.stringify(offeredMessages)), 32_000_000);
          return;
        }
        if (budget !== "none") {
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          });
          const imagePath = path.join(attachmentsDir, attachmentRelativePath(attachment)!);
          // The on-disk length deliberately disagrees with sizeBytes.
          yield* fileSystem.writeFile(imagePath, Buffer.alloc(4 * 1024 * 1024));
          if (["later-images", "partial-images"].includes(budget)) {
            const documentPath = path.join(attachmentsDir, attachmentRelativePath(document)!);
            yield* fileSystem.writeFile(
              documentPath,
              Buffer.concat([
                pdfBytes.subarray(0, -5),
                Buffer.alloc(
                  (budget === "later-images" ? 19 : 16) * 1024 * 1024 - pdfBytes.length,
                  32,
                ),
                Buffer.from("%%EOF"),
              ]),
            );
            yield* runtime.startTurn({
              ...turnInput,
              message: { ...turnInput.message, attachments: [document] },
            });
            assert.include(
              JSON.stringify(offeredMessages[0]!.message.content),
              '"type":"document"',
            );
            const message = { ...turnInput.message, attachments: [attachment, attachment] };
            yield* runtime.interruptTurn({ providerThread, providerTurnId });
            const laterAttemptId = RunAttemptId.make("attempt-claude-attachments-later");
            yield* runtime.startTurn({
              ...turnInput,
              attemptId: laterAttemptId,
              providerTurnOrdinal: 2,
              nativeThreadHasTurns: true,
              message,
            });
            const sent = offeredMessages.at(-1)!.message.content;
            assert.isArray(sent);
            assert.lengthOf(
              typeof sent === "string" ? [] : sent.filter((block) => block.type === "image"),
              budget === "partial-images" ? 1 : 0,
            );
            assert.include(JSON.stringify(sent), JSON.stringify(imagePath).slice(1, -1));
            yield* runtime.steerTurn({
              threadId,
              runId: RunId.make("run-claude-attachments"),
              providerThread,
              providerTurnId: idAllocator.derive.providerTurn({
                driver: CLAUDE_PROVIDER,
                nativeTurnId: `turn:${laterAttemptId}`,
              }),
              message,
            });
            const steered = offeredMessages.at(-1)!.message.content;
            assert.isArray(steered);
            assert.lengthOf(
              typeof steered === "string" ? [] : steered.filter((block) => block.type === "image"),
              0,
            );
            assert.include(JSON.stringify(steered), JSON.stringify(imagePath).slice(1, -1));
            assert.isBelow(
              Buffer.byteLength(JSON.stringify(offeredMessages.map((message) => message.message))),
              32_000_000,
            );
            return;
          }
          if (budget === "retained-documents") {
            yield* fileSystem.writeFile(
              path.join(attachmentsDir, attachmentRelativePath(document)!),
              Buffer.concat([
                pdfBytes.subarray(0, pdfBytes.length - 5),
                Buffer.alloc(10 * 1024 * 1024, 32),
                Buffer.from("%%EOF"),
              ]),
            );
          }
          yield* runtime.startTurn({
            ...turnInput,
            message: {
              ...turnInput.message,
              text: budget === "retained-text" ? "x".repeat(10 * 1024 * 1024) : prompt,
              attachments:
                budget === "retained-text"
                  ? []
                  : budget === "retained-documents"
                    ? [document]
                    : [attachment, attachment],
            },
          });
          const largePdf = Buffer.concat([
            pdfBytes.subarray(0, pdfBytes.length - 5),
            Buffer.alloc(
              (budget === "retained-documents" ? 20 : 19) * 1024 * 1024 - pdfBytes.length,
              32,
            ),
            Buffer.from("%%EOF"),
          ]);
          const documentPath = path.join(attachmentsDir, attachmentRelativePath(document)!);
          yield* fileSystem.writeFile(documentPath, largePdf);
          yield* runtime.steerTurn({
            threadId,
            runId: RunId.make("run-claude-attachments"),
            providerThread,
            providerTurnId,
            message: {
              ...turnInput.message,
              attachments:
                budget === "same-message-images" ? [document, attachment, attachment] : [document],
            },
          });
          const sent = offeredMessages.at(-1)!.message.content;
          assert.isArray(sent);
          assert.lengthOf(
            typeof sent === "string" ? [] : sent.filter((block) => block.type === "document"),
            0,
            budget,
          );
          assert.include(JSON.stringify(sent), JSON.stringify(documentPath).slice(1, -1));
          return;
        }
        if (!resumed) {
          const undelivered = Buffer.from(
            `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 60 >> endobj\n${Array.from({ length: 60 }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n")}\n%%EOF`,
          );
          yield* fileSystem.writeFile(
            path.join(attachmentsDir, attachmentRelativePath(document)!),
            undelivered,
          );
          failOpen = true;
          assert.isTrue(Exit.isFailure(yield* runtime.startTurn(turnInput).pipe(Effect.exit)));
          assert.lengthOf(offeredMessages, 0);
          yield* fileSystem.writeFile(
            path.join(attachmentsDir, attachmentRelativePath(document)!),
            pdfBytes,
          );
        }
        yield* runtime.startTurn(turnInput);

        const expectedImageBlock = {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: "AQIDBA==",
          },
        } as const;
        const expectedDocumentBlock = {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: Buffer.from(pdfBytes).toString("base64"),
          },
        } as const;
        const expectedAttachmentPath = path.join(
          attachmentsDir,
          attachmentRelativePath(attachment)!,
        );
        const expectedDocumentPath = path.join(attachmentsDir, attachmentRelativePath(document)!);
        const attachmentNotes = `\n\n[Attached image "diagram.png" is saved at: ${expectedAttachmentPath}]${resumed ? "" : `\n\n[Attached file "requirements.pdf" is saved at: ${expectedDocumentPath}]`}`;
        const requestBlock = { type: "text" as const, text: expectedText + attachmentNotes };
        const expectedContent = command
          ? [
              requestBlock,
              expectedImageBlock,
              ...(!resumed ? [expectedDocumentBlock] : []),
              { type: "text" as const, text: command + attachmentNotes },
            ]
          : [expectedImageBlock, ...(!resumed ? [expectedDocumentBlock] : []), requestBlock];
        assert.deepEqual(offeredMessages[0]?.message.content, expectedContent);

        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CLAUDE_PROVIDER,
          nativeTurnId: `turn:${attemptId}`,
        });
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make("run-claude-attachments"),
          providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-claude-attachments-steer"),
            text: prompt,
            attachments: resumed ? [attachment] : [attachment, document],
          },
        });

        assert.equal(offeredMessages[1]?.priority, "next");
        assert.deepEqual(offeredMessages[1]?.message.content, expectedContent);
        const documentPath = path.join(attachmentsDir, attachmentRelativePath(document)!);
        for (const scenario of [
          "pages",
          "bytes",
          "invalid",
          "invalid-page-tree",
          "object-stream",
          "encrypted",
          "cyclic-tree",
          "unterminated-string",
          "missing-eof",
          "escaped-name",
          "incremental",
          "indirect-count",
          "indirect-type",
          "indirect-kids",
          "indirect-101-pages",
          "aggregate-pages",
          "retained-pages",
          "delivery-failure",
          "pasted-text",
          "text-only",
        ]) {
          let attachments: ReadonlyArray<ChatAttachment> = [document];
          if (
            ["pages", "aggregate-pages", "retained-pages", "delivery-failure"].includes(scenario)
          ) {
            const pages = scenario === "pages" ? 101 : scenario === "delivery-failure" ? 30 : 60;
            const large = Buffer.from(
              `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count ${pages} >> endobj\n${Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n")}\n%%EOF`,
            );
            yield* fileSystem.writeFile(documentPath, large);
            if (scenario === "aggregate-pages") {
              const second = {
                ...document,
                id: ChatAttachmentId.make("second-pdf"),
                name: "second.pdf",
              };
              yield* fileSystem.copyFile(
                documentPath,
                path.join(attachmentsDir, attachmentRelativePath(second)!),
              );
              attachments = [document, second];
            }
          } else if (scenario.startsWith("indirect-")) {
            const raw =
              scenario === "indirect-count" || scenario === "indirect-101-pages"
                ? `%PDF-1.7\n1 0 obj ${scenario === "indirect-count" ? 1 : 101} endobj\n2 0 obj << /Type /Catalog /Pages 3 0 R >> endobj\n3 0 obj << /Type /Pages /Count 1 0 R /Kids [${Array.from({ length: scenario === "indirect-count" ? 1 : 101 }, (_, i) => `${i + 4} 0 R`).join(" ")}] >> endobj\n4 0 obj << /Type /Page /Parent 3 0 R >> endobj\n${scenario === "indirect-count" ? "" : Array.from({ length: 100 }, (_, i) => `${i + 5} 0 obj << /Type 105 0 R /Parent 3 0 R >> endobj`).join("\n")}\n105 0 obj /Page endobj\n%%EOF`
                : scenario === "indirect-type"
                  ? pdfBytes
                      .toString()
                      .replace(
                        "%%EOF",
                        "4 0 obj << /Type 5 0 R >> endobj\n5 0 obj /Annot endobj\n%%EOF",
                      )
                  : pdfBytes
                      .toString()
                      .replace("/Kids [3 0 R]", "/Kids 4 0 R")
                      .replace("%%EOF", "4 0 obj [3 0 R] endobj\n%%EOF");
            yield* fileSystem.writeFileString(documentPath, raw);
          } else if (scenario === "bytes") {
            yield* fileSystem.truncate(documentPath, 20 * 1024 * 1024 + 1);
          } else if (scenario === "invalid") {
            yield* fileSystem.writeFileString(documentPath, "This is not a PDF");
          } else if (scenario === "invalid-page-tree") {
            const malformedBytes = Buffer.from(
              "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 42 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF",
            );
            yield* fileSystem.writeFile(documentPath, malformedBytes);
          } else if (["object-stream", "encrypted", "cyclic-tree"].includes(scenario)) {
            const suffix =
              scenario === "encrypted"
                ? "/Encrypt 9 0 R"
                : scenario === "cyclic-tree"
                  ? "/Count 0 /Kids [2 0 R]"
                  : "/Type /ObjStm /Filter /FlateDecode /Length 1000000000";
            yield* fileSystem.writeFile(
              documentPath,
              Buffer.concat([
                pdfBytes.subarray(0, pdfBytes.length - 5),
                Buffer.from(`\n4 0 obj << ${suffix} >> stream\nx\nendstream endobj\n%%EOF`),
              ]),
            );
          } else if (
            ["unterminated-string", "missing-eof", "escaped-name", "incremental"].includes(scenario)
          ) {
            const raw = pdfBytes.toString();
            yield* fileSystem.writeFileString(
              documentPath,
              scenario === "missing-eof"
                ? raw.slice(0, -5)
                : scenario === "escaped-name"
                  ? raw.replace("/Type /Page ", "/Type /Pa#67e ")
                  : raw.replace(
                      "%%EOF",
                      scenario === "incremental" ? "/Prev 42\n%%EOF" : "(unfinished\n%%EOF",
                    ),
            );
          } else if (scenario === "pasted-text") {
            yield* fileSystem.writeFile(documentPath, pdfBytes);
            attachments = [{ ...document, source: { _tag: "pasted-text" } }];
          } else {
            attachments = [];
            yield* fileSystem.remove(documentPath);
          }
          const steering = {
            threadId,
            runId: RunId.make("run-claude-attachments"),
            providerThread,
            providerTurnId,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`message-${scenario}`),
              text: "Continue.",
              attachments,
            },
          } satisfies ProviderAdapter.ProviderAdapterV2SteerInput;
          if (scenario === "delivery-failure") {
            failOffer = true;
            assert.isTrue(Exit.isFailure(yield* runtime.steerTurn(steering).pipe(Effect.exit)));
          }
          yield* runtime.steerTurn(steering);

          const sent = offeredMessages.at(-1)!.message.content;
          const documents =
            typeof sent === "string" ? [] : sent.filter((block) => block.type === "document");
          assert.lengthOf(
            documents,
            ["aggregate-pages", "delivery-failure"].includes(scenario) ? 1 : 0,
            scenario,
          );
          if (scenario === "text-only")
            assert.equal(sent, ultrathink ? "Ultrathink:\nContinue." : "Continue.");
          else assert.include(JSON.stringify(sent), JSON.stringify(documentPath).slice(1, -1));
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});

const providerThreadJson = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ProviderThread));

const encodeProviderThreadJson = Schema.encodeEffect(providerThreadJson);

const decodeProviderThreadJson = Schema.decodeUnknownEffect(providerThreadJson);

describe("ClaudeAdapterV2 background wake turns", () => {
  it.effect.each(["release-after", "cancel-after", "release-before", "resume-pending"] as const)(
    "keeps attachment reservations across compaction: %s boundary",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const backgrounding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          backgroundTasks: () =>
            Deferred.succeed(backgrounding, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(true),
            ),
        });
        const document = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make("compacting-document"),
          name: "compacting.pdf",
          mimeType: "application/pdf",
          sizeBytes: 19 * 1024 * 1024,
        });
        const pages = Buffer.from(
          `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 60 >> endobj\n${Array.from({ length: 60 }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n")}\n`,
        );
        yield* fileSystem.writeFile(
          path.join(harness.attachmentsDir, attachmentRelativePath(document)!),
          Buffer.concat([
            pages,
            Buffer.alloc(document.sizeBytes - pages.length - 5, 32),
            Buffer.from("%%EOF"),
          ]),
        );
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("compacting-reservation"),
          text: "Audit with a subagent.",
          attachments: [],
        });
        yield* harness.runtime.startTurn(input);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: "compacting-task",
            tool_use_id: "compacting-tool",
            description: "Audit",
            subagent_type: "general-purpose",
            is_backgrounded: false,
            task_type: "local_agent",
            prompt: "Audit.",
            uuid: "00000000-0000-4000-8000-000000000811",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        const steer = harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("compacting-steer"),
            text: "Read this PDF.",
            attachments: [document],
          },
        });
        const pending = yield* Effect.forkScoped(steer);
        yield* Deferred.await(backgrounding);
        assert.lengthOf(harness.offeredMessages, 1);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: "00000000-0000-4000-8000-000000000812",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        if (outcome === "release-before") {
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(pending);
        }
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "auto", pre_tokens: 1500, post_tokens: 400 },
            uuid: "00000000-0000-4000-8000-000000000813",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        if (outcome === "cancel-after") {
          yield* Fiber.interrupt(pending);
          assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(pending)));
        } else if (outcome === "release-after") {
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(pending);
        }
        // Flush the budget update through the event stream before trying again.
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000814", result: "Read." }),
        );
        yield* Queue.take(harness.terminalReceipts);
        const updates = harness.events.flatMap((event) =>
          event.type === "provider_thread.updated" ? [event.providerThread] : [],
        );
        for (const thread of updates) {
          yield* decodeProviderThreadJson(yield* encodeProviderThreadJson(thread));
        }
        const persisted = yield* decodeProviderThreadJson(
          yield* encodeProviderThreadJson(updates.at(-1)!),
        );
        const usage = persisted.nativeMetadata?.claudeAttachmentBudget;
        const undelivered = outcome === "cancel-after" || outcome === "resume-pending";
        assert.equal(usage?.pagesUsed, undelivered ? 0 : 60);
        if (undelivered) assert.equal(usage?.bytesUsed, 0);
        else assert.isAbove(usage?.bytesUsed ?? 0, 25 * 1024 * 1024);
        const next = outcome === "resume-pending" ? yield* makeWakeHarness : harness;
        const providerThread =
          outcome === "resume-pending"
            ? yield* next.runtime.resumeThread({ providerThread: persisted })
            : persisted;
        if (outcome === "resume-pending") {
          assert.lengthOf(harness.offeredMessages, 1);
          yield* fileSystem.copyFile(
            path.join(harness.attachmentsDir, attachmentRelativePath(document)!),
            path.join(next.attachmentsDir, attachmentRelativePath(document)!),
          );
        }
        yield* next.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: next.threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("after-compacting-reservation"),
            text: "Read this PDF again.",
            attachments: [document],
            providerTurnOrdinal: 2,
            nativeThreadHasTurns: true,
          }),
        );
        if (outcome === "resume-pending") {
          assert.equal(next.getOpenedOptions()?.resume, WAKE_NATIVE_SESSION);
        }
        const delivered = next.offeredMessages.slice(outcome === "resume-pending" ? 0 : 1);
        const documents = delivered.flatMap((message) =>
          Array.isArray(message.message.content)
            ? message.message.content.filter((block) => block.type === "document")
            : [],
        );
        assert.lengthOf(documents, 1);
        assert.isBelow(
          Buffer.byteLength(encodeJsonString(delivered.map((message) => message.message.content))),
          32_000_000,
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  const attachmentBudgetOutcomes = [
    "resume",
    "legacy",
    "compacted",
    "preserved-segment",
    "preserved-messages",
    "failed",
    "stopped",
    "fork-bytes",
    "fork-pages",
  ] as const;

  it.effect.each(attachmentBudgetOutcomes)(
    "restores retained attachment counters after %s",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const document = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make("budget-document"),
          name: "budget.pdf",
          mimeType: "application/pdf",
          sizeBytes: 19 * 1024 * 1024,
        });
        const image = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("budget-image"),
          name: "budget.png",
          mimeType: "image/png",
          sizeBytes: 4 * 1024 * 1024,
        });
        const pages = Buffer.from(
          `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 100 >> endobj\n${Array.from({ length: 100 }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n")}\n`,
        );
        const persisted = yield* Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* makeWakeHarness;
            yield* fileSystem.writeFile(
              path.join(harness.attachmentsDir, attachmentRelativePath(document)!),
              Buffer.concat([
                pages,
                Buffer.alloc(document.sizeBytes - pages.length - 5, 32),
                Buffer.from("%%EOF"),
              ]),
            );
            yield* harness.runtime.startTurn(
              makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make("spend-attachment-budget"),
                text: "Read this PDF.",
                attachments: [document],
              }),
            );
            const first = harness.offeredMessages[0]?.message.content;
            assert.isArray(first);
            if (Array.isArray(first)) assert.equal(first[0]?.type, "document");
            if (
              [
                "compacted",
                "preserved-segment",
                "preserved-messages",
                "failed",
                "stopped",
              ].includes(outcome)
            ) {
              yield* harness.offerAndWait(
                claudeSdkFrame({
                  type: "system",
                  subtype: "status",
                  status: "compacting",
                  uuid: "00000000-0000-4000-8000-000000000801",
                  session_id: WAKE_NATIVE_SESSION,
                }),
              );
              yield* harness.offerAndWait(
                claudeSdkFrame(
                  outcome === "compacted" ||
                    outcome === "preserved-segment" ||
                    outcome === "preserved-messages"
                    ? {
                        type: "system",
                        subtype: "compact_boundary",
                        compact_metadata: {
                          trigger: "auto",
                          pre_tokens: 1500,
                          post_tokens: 400,
                          ...(outcome === "preserved-segment"
                            ? {
                                preserved_segment: {
                                  head_uuid: harness.promptUuid(0),
                                  tail_uuid: harness.promptUuid(0),
                                  anchor_uuid: "00000000-0000-4000-8000-000000000802",
                                },
                              }
                            : outcome === "preserved-messages"
                              ? {
                                  preserved_messages: {
                                    anchor_uuid: "00000000-0000-4000-8000-000000000802",
                                    uuids: [harness.promptUuid(0)],
                                  },
                                }
                              : {}),
                        },
                        uuid: "00000000-0000-4000-8000-000000000802",
                        session_id: WAKE_NATIVE_SESSION,
                      }
                    : {
                        type: "system",
                        subtype: "status",
                        status: null,
                        ...(outcome === "failed"
                          ? { compact_result: "failed", compact_error: "Could not compact." }
                          : {}),
                        uuid: "00000000-0000-4000-8000-000000000802",
                        session_id: WAKE_NATIVE_SESSION,
                      },
                ),
              );
            }
            yield* harness.offerAndWait(
              makeResultFrame({
                uuid: "00000000-0000-4000-8000-000000000803",
                result: "Read.",
              }),
            );
            yield* Queue.take(harness.terminalReceipts);
            const event = harness.events.findLast(
              (entry) => entry.type === "provider_thread.updated",
            );
            assert.equal(event?.type, "provider_thread.updated");
            if (event?.type !== "provider_thread.updated")
              return yield* Effect.die("Missing persisted thread");
            const budget = event.providerThread.nativeMetadata?.claudeAttachmentBudget;
            assert.isDefined(budget);
            if (outcome === "compacted") assert.deepEqual(budget, { bytesUsed: 0, pagesUsed: 0 });
            else {
              assert.equal(budget?.pagesUsed, 100);
              assert.isAbove(budget?.bytesUsed ?? 0, 25 * 1024 * 1024);
            }
            // Exercise the same schema boundary as the persisted provider thread.
            return yield* decodeProviderThreadJson(
              yield* encodeProviderThreadJson({
                ...event.providerThread,
                ...(outcome === "legacy" ? { nativeMetadata: null } : {}),
              }),
            );
          }),
        );
        const fork = outcome === "fork-bytes" || outcome === "fork-pages";
        const inherited = fork
          ? yield* Effect.scoped(
              Effect.gen(function* () {
                const harness = yield* makeWakeHarnessWithOptions({
                  forkSession: () =>
                    Effect.succeed({
                      sessionId: "forked-native-session",
                      ...(outcome === "fork-bytes"
                        ? { headMessageId: "forked-assistant-head" }
                        : {}),
                    }),
                });
                const forked = yield* harness.runtime.forkThread({
                  sourceProviderThread: persisted,
                  targetThreadId: harness.threadId,
                });
                return yield* decodeProviderThreadJson(yield* encodeProviderThreadJson(forked));
              }),
            )
          : persisted;
        const resumed = yield* makeWakeHarness;
        const providerThread = yield* resumed.runtime.resumeThread({ providerThread: inherited });
        yield* fileSystem.writeFileString(
          path.join(resumed.attachmentsDir, attachmentRelativePath(document)!),
          "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF",
        );
        yield* fileSystem.writeFile(
          path.join(resumed.attachmentsDir, attachmentRelativePath(image)!),
          Buffer.alloc(image.sizeBytes, 1),
        );
        yield* resumed.runtime.startTurn({
          ...makeClaudeTestTurnInput({
            threadId: resumed.threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("resume-attachment-budget"),
            text: "Read the PDF and both images.",
            attachments:
              outcome === "fork-bytes"
                ? [image, image]
                : outcome === "fork-pages"
                  ? [document]
                  : [document, image, image],
          }),
          nativeThreadHasTurns: true,
        });
        assert.equal(
          resumed.getOpenedOptions()?.resume,
          fork ? "forked-native-session" : WAKE_NATIVE_SESSION,
        );
        const content = resumed.offeredMessages[0]?.message.content;
        assert.isArray(content);
        if (!Array.isArray(content)) return;
        const native = outcome === "legacy" || outcome === "compacted";
        assert.equal(content.filter((block) => block.type === "document").length, native ? 1 : 0);
        assert.equal(content.filter((block) => block.type === "image").length, native ? 2 : 0);
        assert.isBelow(Buffer.byteLength(encodeJsonString(content)), 32_000_000);
        if (fork) {
          assert.deepEqual(
            inherited.nativeMetadata?.claudeAttachmentBudget,
            persisted.nativeMetadata?.claudeAttachmentBudget,
          );
          assert.equal(
            inherited.nativeMetadata?.forkHeadMessageId,
            outcome === "fork-bytes" ? "forked-assistant-head" : undefined,
          );
          assert.isBelow(
            (persisted.nativeMetadata?.claudeAttachmentBudget?.bytesUsed ?? 0) +
              Buffer.byteLength(encodeJsonString(content)),
            32_000_000,
          );
          assert.include(encodeJsonString(content), "budget.");
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});
