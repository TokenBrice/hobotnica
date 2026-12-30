import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatFileAttachment,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { resolveSelfInvocation } from "@hobotnica/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import { bundledMockAgentPath, toMockAgentEnv } from "../../testUtils/bundledAcpAgents.ts";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";
import { threadFixture } from "../testkit/OrchestrationBuilders.ts";
import { layerSession } from "./AntigravityAdapterV2.testkit.ts";

const isResumeThreadError = Schema.is(ProviderAdapter.ProviderAdapterResumeThreadError);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      // effect-acp keeps the last handler registered per method; so does this.
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
      const requestLog = path.join(logs, "requests.ndjson");
      const crypto = yield* SecureRandom.SecureRandom;
      const instanceId = ProviderInstanceId.make("antigravity-containment-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: toMockAgentEnv({ antigravity: true, requestLogPath: requestLog }),
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              handleWriteTextFile: (handler) =>
                Effect.sync(() => {
                  writeTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const threadId = ThreadId.make("thread-antigravity-containment");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-containment"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const requests = (yield* fileSystem.readFileString(requestLog))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              method?: string;
              params?: {
                clientCapabilities?: { fs?: unknown };
                clientInfo?: { name?: string };
                additionalDirectories?: unknown;
              };
            },
        );
      const initialize = requests.find((request) => request.method === "initialize");
      // agy runs shell commands from its lexicographically first root, so attachments
      // must reach it through client reads, never as an extra workspace root.
      assert.isUndefined(
        requests.find((request) => request.method === "session/new")?.params?.additionalDirectories,
      );
      assert.deepEqual(initialize?.params?.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(initialize?.params?.clientInfo?.name, "hobotnica");
      assert.isUndefined(writeTextFile);
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file reads");
      }
      const context = (method: string) => ({ requestId: `test-${method}`, method });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      const pasted = yield* readTextFile(
        { sessionId: "mock-session-1", path: attachment },
        context("fs/read_text_file"),
      );
      assert.equal(pasted.content, "pasted");
      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      const sliced = yield* readTextFile(
        { sessionId: "mock-session-1", path: insidePath, line: 2, limit: 1 },
        context("fs/read_text_file"),
      );
      assert.equal(sliced.content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");
      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        const binaryRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: binaryPath },
          context("fs/read_text_file"),
        ).pipe(Effect.flip);
        assert.propertyVal(binaryRead, "code", -32602, `${name} is refused as binary`);
      }

      const outsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: outsideFile },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideRead));
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      const linkedRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: linkPath },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedRead), "a read through an escaping symlink is denied");
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      const viaInsideLink = yield* readTextFile(
        { sessionId: "mock-session-1", path: insideLink },
        context("fs/read_text_file"),
      );
      assert.equal(viaInsideLink.content, "inside");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect.each([
    { workspace: "same", method: "resume" },
    { workspace: "unknown", method: "resume" },
    { workspace: "other", method: "resume" },
    { workspace: "other", method: "load" },
  ] as const)(
    "checks $workspace workspace metadata on native session $method",
    ({ workspace, method }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const sessionId = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
        if (workspace !== "unknown") {
          yield* fs.writeFileString(
            path.join(conversations, `${sessionId}.meta`),
            JSON.stringify({
              cwd: workspace === "same" ? cwd : yield* fs.makeTempDirectoryScoped(),
            }),
          );
        }
        const command = yield* HostProcess.ExecutablePath;
        const mockAgentPath = yield* bundledMockAgentPath;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const random = yield* SecureRandom.SecureRandom;
        const instanceId = ProviderInstanceId.make("antigravity-move-test");
        const attempts: Array<string | undefined> = [];
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          profileDirectory,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) => {
            attempts.push(input.resumeSessionId);
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: toMockAgentEnv({ antigravity: true }),
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.map((runtime) => ({
                ...runtime,
                start: () =>
                  runtime.start().pipe(
                    Effect.map((started) =>
                      method === "resume"
                        ? started
                        : {
                            ...started,
                            initializeResult: {
                              ...started.initializeResult,
                              agentCapabilities: { loadSession: true },
                            },
                          },
                    ),
                  ),
              })),
            );
          },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const threadId = ThreadId.make("antigravity-move");
        const modelSelection = { instanceId, model: "gemini-test-low" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
        const session = yield* adapter.openSession({
          threadId,
          modelSelection,
          runtimePolicy,
          providerSessionId: ProviderSessionId.make("antigravity-move-session"),
          initialNativeThreadId: sessionId,
        });
        const thread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
        assert.deepEqual(attempts, workspace === "other" ? [sessionId, undefined] : [sessionId]);
        assert.equal(
          thread.nativeThreadRef?.nativeId,
          workspace === "other" ? "mock-session-1" : sessionId,
        );
        if (workspace === "other") {
          const oldThread = {
            ...thread,
            nativeThreadRef: { ...thread.nativeThreadRef!, nativeId: sessionId },
          };
          // The first failure is cached. The second activation runs on the fallback runtime.
          for (const expectedMethod of ["session/resume", `session/${method}`]) {
            const failure = yield* Effect.flip(session.resumeThread({ providerThread: oldThread }));
            const cause = isResumeThreadError(failure) ? failure.cause : undefined;
            assert.isTrue(
              isAcpRequestError(cause) && cause.code === -32602 && cause.method === expectedMethod,
            );
          }
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-workspace-change-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: toMockAgentEnv({ antigravity: true, hangPromptForever: true }),
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              prompt: (request) =>
                Deferred.succeed(promptReceived, request).pipe(
                  Effect.andThen(runtime.prompt(request)),
                ),
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    initializeResult: {
                      ...started.initializeResult,
                      agentCapabilities: {
                        ...started.initializeResult.agentCapabilities,
                        promptCapabilities: { image: true, audio: true, embeddedContext: true },
                      },
                    },
                  })),
                ),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");
      const extraA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-extra-a-" });
      const extraB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-extra-b-" });
      yield* fileSystem.writeFileString(path.join(extraA, "a.txt"), "from extra a");
      yield* fileSystem.writeFileString(path.join(extraB, "b.txt"), "from extra b");
      const policyFor = (cwd: string) => {
        const extraRoot = cwd === workspaceA ? extraA : extraB;
        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
          workspace: {
            folders: [{ name: "extra", path: extraRoot, isGitRepository: false }],
            extraRoots: [extraRoot],
          },
        });
      };
      const threadId = ThreadId.make("thread-antigravity-workspace-change");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-workspace-change"),
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const now = yield* DateTime.now;
      yield* session
        .startTurn({
          appThread: threadFixture({
            id: threadId,
            projectId: ProjectId.make("project-antigravity-workspace-change"),
            title: "Antigravity workspace change",
            providerInstanceId: instanceId,
            modelSelection,
            worktreePath: workspaceB,
            activeProviderThreadId: providerThread.id,
            createdAt: now,
          }),
          threadId,
          runId: RunId.make("run-antigravity-workspace-change"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-workspace-change"),
          rootNodeId: NodeId.make("node-antigravity-workspace-change"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-antigravity-workspace-change"),
            text: "read b.txt",
            attachments: [document],
          },
          modelSelection,
          runtimePolicy: policyFor(workspaceB),
        })
        .pipe(Effect.forkScoped);
      yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((block) => block.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      assert.include(JSON.stringify(sent.prompt), JSON.stringify(documentPath).slice(1, -1));
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const fromB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
        context,
      );
      assert.equal(fromB.content, "from b");
      const fromA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromA), "the previous workspace is no longer readable");
      const fromExtraB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(extraB, "b.txt") },
        context,
      );
      assert.equal(fromExtraB.content, "from extra b");
      const fromExtraA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(extraA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromExtraA), "the previous extra folder is no longer readable");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 extraRoots and steer read repair", () => {
  it.effect(
    "allows fs/read_text_file inside runtimePolicy.workspace.extraRoots and denies paths outside allowed roots",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* bundledMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-extra-roots-cwd-",
        });
        const extraRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-extra-roots-extra-",
        });
        const outsideRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "antigravity-extra-roots-outside-",
        });
        const extraFile = path.join(extraRoot, "shared.ts");
        const outsideFile = path.join(outsideRoot, "secret.txt");
        yield* fileSystem.writeFileString(extraFile, "export const fromExtra = true;\n");
        yield* fileSystem.writeFileString(outsideFile, "top-secret\n");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("antigravity-extra-roots-test");
        const threadId = ThreadId.make("thread-antigravity-extra-roots");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: toMockAgentEnv({ antigravity: true }),
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleReadTextFile: (handler) =>
                  Effect.sync(() => {
                    readTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
          workspace: {
            folders: [{ name: "extra", path: extraRoot, isGitRepository: false }],
            extraRoots: [extraRoot],
          },
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-extra-roots"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        assert.isDefined(readTextFile);
        if (readTextFile === undefined) return;
        const fromExtra = yield* readTextFile(
          { sessionId: "mock-session-1", path: extraFile },
          { requestId: "read-extra", method: "fs/read_text_file" },
        );
        assert.equal(fromExtra.content, "export const fromExtra = true;\n");
        const fromOutside = yield* readTextFile(
          { sessionId: "mock-session-1", path: outsideFile },
          { requestId: "read-outside", method: "fs/read_text_file" },
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(fromOutside));
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect("preserves read-repair state across a mid-turn steer and resets it on a new turn", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* bundledMockAgentPath;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "antigravity-steer-read-repair-",
      });
      const target = path.join(workspace, "notes.md");
      yield* fileSystem.writeFileString(target, "hello\n");

      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const firstPromptReady = yield* Deferred.make<void>();
      const releaseFirstPrompt = yield* Deferred.make<void>();
      let promptCall = 0;
      const instanceId = ProviderInstanceId.make("antigravity-steer-read-repair-test");
      const threadId = ThreadId.make("thread-antigravity-steer-read-repair");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: toMockAgentEnv({ antigravity: true, agentVersion: "1.5.11" }),
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              prompt: (_payload, promptOptions) =>
                Effect.gen(function* () {
                  const call = ++promptCall;
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (sessionUpdate === undefined || readTextFile === undefined) {
                    return yield* Effect.die("missing handlers");
                  }
                  const send = sessionUpdate;
                  const handleRead = readTextFile;
                  const emitUpdate = (update: EffectAcpSchema.SessionUpdate) =>
                    send(
                      normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                    );
                  if (call === 1) {
                    // Turn 1 announces client_view_file and serves it, then waits for a steer.
                    yield* emitUpdate({
                      sessionUpdate: "tool_call",
                      toolCallId: "call_steered_read",
                      title: "Running client_view_file",
                      kind: "read",
                      status: "in_progress",
                      rawInput: { absolute_path: target },
                      locations: [{ path: target }],
                    });
                    yield* handleRead(
                      { sessionId: "mock-session-1", path: target },
                      { requestId: "read-1", method: "fs/read_text_file" },
                    );
                    yield* Deferred.succeed(firstPromptReady, undefined);
                    yield* Deferred.await(releaseFirstPrompt);
                    return { stopReason: "end_turn" as const };
                  }
                  if (call === 2) {
                    // Steer prompt arrives; then an unrelated step error fails call_steered_read.
                    // Repair must keep call_steered_read completed instead of letting it fail.
                    yield* Deferred.succeed(releaseFirstPrompt, undefined);
                    yield* emitUpdate({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "call_steered_read",
                      status: "failed",
                      rawOutput: { error: "unrelated step error" },
                    });
                    // Also leave an unconsumed served read to prove Turn 2 resets credit.
                    yield* handleRead(
                      { sessionId: "mock-session-1", path: target },
                      { requestId: "read-leftover", method: "fs/read_text_file" },
                    );
                    return { stopReason: "end_turn" as const };
                  }
                  // Turn 2: a fresh client_view_file without a new read must NOT inherit Turn 1's credit.
                  yield* emitUpdate({
                    sessionUpdate: "tool_call",
                    toolCallId: "call_turn2_unserved",
                    title: "Running client_view_file",
                    kind: "read",
                    status: "in_progress",
                    rawInput: { absolute_path: target },
                    locations: [{ path: target }],
                  });
                  yield* emitUpdate({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "call_turn2_unserved",
                    status: "failed",
                    rawOutput: { error: "turn 2 error" },
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-steer-repair"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const terminal1 = yield* Deferred.make<void>();
      const terminal2 = yield* Deferred.make<void>();
      let terminalCount = 0;
      const collector = yield* session.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "turn.terminal") {
              terminalCount += 1;
              if (terminalCount === 1) yield* Deferred.succeed(terminal1, undefined);
              if (terminalCount === 2) yield* Deferred.succeed(terminal2, undefined);
            }
          }),
        ),
        Effect.forkScoped,
      );
      const appThread = threadFixture({
        id: threadId,
        projectId: ProjectId.make("project-antigravity-steer-repair"),
        title: "Antigravity steer read repair",
        providerInstanceId: instanceId,
        modelSelection,
        worktreePath: workspace,
        activeProviderThreadId: providerThread.id,
        createdAt: now,
      });
      yield* session.startTurn({
        appThread,
        threadId,
        runId: RunId.make("run-steer-repair-1"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-steer-repair-1"),
        rootNodeId: NodeId.make("node-steer-repair-1"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-steer-repair-1"),
          text: "first turn",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      yield* Deferred.await(firstPromptReady);
      const turn1Id = events.find((event) => event.type === "provider_turn.updated");
      assert.isDefined(turn1Id);
      if (turn1Id?.type !== "provider_turn.updated") return;
      assert.isDefined(session.steerTurn);
      if (session.steerTurn === undefined) return;
      yield* session.steerTurn({
        threadId,
        runId: RunId.make("run-steer-repair-1"),
        providerThread,
        providerTurnId: turn1Id.providerTurn.id,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-steer-repair-steer"),
          text: "mid-turn steer",
          attachments: [],
        },
        modelSelection,
      });
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(terminal1);

      const steeredStatuses = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "call_steered_read"
          ? [event.turnItem.status]
          : [],
      );
      assert.isTrue(steeredStatuses.length > 0);
      assert.equal(steeredStatuses.at(-1), "completed");
      assert.isFalse(steeredStatuses.includes("failed"));

      yield* session.startTurn({
        appThread,
        threadId,
        runId: RunId.make("run-steer-repair-2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt-steer-repair-2"),
        rootNodeId: NodeId.make("node-steer-repair-2"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-steer-repair-2"),
          text: "second turn",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(terminal2);
      yield* Fiber.interrupt(collector);

      const turn2Statuses = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "call_turn2_unserved"
          ? [event.turnItem.status]
          : [],
      );
      assert.equal(turn2Statuses.at(-1), "failed");
    }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );
});
