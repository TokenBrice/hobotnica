import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  OrchestratorMcpRequestSecretInput,
  ProjectId,
  type OrchestrationV2ServerCommand,
  SecretProviderId,
  SecretProviderKind,
  SecretRequestAnswerInput,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import { defineSecretProviderDriver } from "@hobotnica/secret-provider-core/server/driver";
import * as SecretResolver from "@hobotnica/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@hobotnica/secret-provider-core/shared/definition";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Tracer from "effect/Tracer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "./SecretRequests.ts";

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");
const decodeSecretInput = Schema.decodeUnknownEffect(OrchestratorMcpRequestSecretInput);
const decodeSecretInputExit = Schema.decodeUnknownExit(OrchestratorMcpRequestSecretInput);

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [driver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly removed: string[];
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly delivery?: "file" | "secretRef";
    readonly card?: { status: string; generation?: number };
    readonly commitThenFail?: boolean;
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly directory?: string;
    readonly initialStored?: Map<string, Uint8Array>;
    readonly failFirstReadOf?: string;
    readonly runStatus?: string;
    readonly removeFails?: boolean;
    readonly closedFirst?: boolean;
    readonly failedRecords?: number;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
    readonly afterCreate?: Effect.Effect<void>;
    readonly beforeDecline?: Effect.Effect<void>;
    readonly realStoreDirectory?: string;
    readonly fileSystem?: FileSystem.FileSystem;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = options.initialStored ?? new Map<string, Uint8Array>();
    const removed: string[] = [];
    let failFirstReadOf = options.failFirstReadOf;
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const card = options.card ?? { status: "pending" };
    let failedRecords = options.failedRecords ?? 0;
    const requestThreadId = options.threadId ?? threadId;
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      options.fileSystem === undefined
        ? Layer.empty
        : Layer.succeed(FileSystem.FileSystem, options.fileSystem),
      options.resolver ?? fakeVault().layer,
      options.realStoreDirectory !== undefined
        ? ServerSecretStore.layerAt(options.realStoreDirectory).pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(HostProcess.HomeDirectory, options.realStoreDirectory),
                Layer.succeed(HostProcess.WorkingDirectory, options.realStoreDirectory),
              ),
            ),
          )
        : Layer.succeed(
            ServerSecretStore.ServerSecretStore,
            ServerSecretStore.ServerSecretStore.of({
              ...(options.directory === undefined ? {} : { directory: options.directory }),
              get: (name) =>
                Effect.yieldNow.pipe(
                  Effect.flatMap(() => {
                    if (name === failFirstReadOf) {
                      failFirstReadOf = undefined;
                      return Effect.fail(
                        new ServerSecretStore.SecretStoreReadError({
                          resource: name,
                          cause: new Error("temporarily unavailable"),
                        }),
                      );
                    }
                    return Effect.succeed(Option.fromNullishOr(stored.get(name)));
                  }),
                ),
              set: (name, value) => Effect.sync(() => void stored.set(name, value)),
              create: (name, value) =>
                stored.has(name)
                  ? Effect.fail(
                      new ServerSecretStore.SecretStorePersistError({
                        resource: name,
                        cause: new PlatformError.PlatformError(
                          new PlatformError.SystemError({
                            _tag: "AlreadyExists",
                            module: "FileSystem",
                            method: "open",
                          }),
                        ),
                      } as never),
                    )
                  : Effect.sync(() => void stored.set(name, value)).pipe(
                      Effect.andThen(options.afterCreate ?? Effect.void),
                    ),
              getOrCreateRandom: (name, bytes) =>
                Effect.sync(() => {
                  const existing = stored.get(name);
                  if (existing) return existing;
                  const value = new Uint8Array(bytes).fill(7);
                  stored.set(name, value);
                  return value;
                }),
              remove: (name) =>
                options.removeFails
                  ? Effect.fail(
                      new ServerSecretStore.SecretStorePersistError({
                        resource: name,
                        cause: new Error("read-only"),
                      }),
                    )
                  : Effect.sync(() => {
                      removed.push(name);
                      stored.delete(name);
                    }),
            }),
          ),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Reads yield like a real store, so two answers can both see a pending card.
        getThreadRecords: () =>
          Effect.yieldNow.pipe(
            Effect.as({
              thread: { projectId },
              runs: [
                { id: "run-1", rootNodeId: "node-root", status: options.runStatus ?? "running" },
              ],
              turnItems: [
                {
                  id: turnItemId,
                  threadId: requestThreadId,
                  runId: "run-1",
                  nodeId: "node-root",
                  type: "secret_request",
                  label: "GitHub token",
                  reason: "Used as GH_TOKEN.",
                  url: "https://github.com/settings/tokens",
                  ...(options.delivery === "file" ? { delivery: "file" } : {}),
                  ...(options.delivery === "secretRef" ? { referenceDelivery: true } : {}),
                  ...(options.fields === undefined ? {} : { fields: options.fields }),
                  secretStatus: card.status,
                  ...(card.generation === undefined ? {} : { answerGeneration: card.generation }),
                },
              ],
            } as never),
          ),
        dispatch: (command) => {
          if (
            command.type === "secret_request.record" &&
            command.secretStatus === "saved" &&
            failedRecords > 0
          ) {
            failedRecords -= 1;
            return Effect.fail(new Error("orchestrator unavailable") as never);
          }
          return Effect.sync(() => {
            dispatched.push(command);
            if (options.closedFirst && command.type === "secret_request.record") {
              card.status = "cancelled";
            } else if (command.type === "secret_request.record" && card.status === "pending") {
              card.status = command.secretStatus;
              if (command.answerGeneration !== undefined)
                card.generation = command.answerGeneration;
            }
            return {} as never;
          }).pipe(
            (effect) =>
              command.type === "secret_request.record" && command.secretStatus === "declined"
                ? Effect.andThen(options.beforeDecline ?? Effect.void, effect)
                : effect,
            Effect.andThen(
              options.commitThenFail &&
                command.type === "secret_request.record" &&
                command.secretStatus === "saved"
                ? Effect.fail(new Error("reply lost after commit") as never)
                : Effect.succeed({} as never),
            ),
          );
        },
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      return yield* body({ service, stored, dispatched, removed });
    }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provide(layerDependencies))));
  });

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

const valuesOf = (stored: Map<string, Uint8Array>) =>
  Array.from(stored.entries())
    .filter(([name]) => name !== "secret-request-salt")
    .map(([, bytes]) => new TextDecoder().decode(bytes));

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      assert.include(dispatched[0] as object, {
        type: "secret_request.record",
        secretStatus: "saved",
        url: "https://github.com/settings/tokens",
      });
      assert.notInclude(Object.values(dispatched[0] as object).map(String), "ghp_secret");

      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

it.effect("a secret provider reference is read once and saved like a typed value", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "reference",
          reference: { provider: vault, reference: "fake://github/token" },
        },
      });
      assert.include(dispatched[0] as object, { secretStatus: "saved" });
      assert.notInclude(JSON.stringify(dispatched), "fake://");
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
    }),
  ),
);

it.effect(
  "an unreadable reference leaves the request pending, and a retry after unlocking works",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const reference = { provider: vault, reference: "fake://github/token" };
          const locked = yield* service
            .answer({ threadId, turnItemId, answer: { type: "reference", reference } })
            .pipe(Effect.flip);
          assert.equal(locked.reason, "reference_unreadable");
          assert.include(locked.message, '"Vault"');
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);

          state.unlocked = true;
          yield* service.answer({ threadId, turnItemId, answer: { type: "reference", reference } });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
        }),
      { resolver: layer },
    );
  },
);

it.effect("a reference to a secret provider that is not configured fails", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      const error = yield* service
        .answer({
          threadId,
          turnItemId,
          answer: {
            type: "reference",
            reference: {
              // Also an Object.prototype key, which must not pass for a configured provider.
              provider: SecretProviderId.make("constructor"),
              reference: "fake://github/token",
            },
          },
        })
        .pipe(Effect.flip);
      assert.equal(error.reason, "reference_unreadable");
      assert.include(error.message, '"constructor"');
      assert.deepEqual(dispatched, []);
    }),
  ),
);

it.effect("two concurrent uses of one ref hand the value out once", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const results = yield* Effect.forEach(
        [service.consume({ ref, projectId }), service.consume({ ref, projectId })],
        Effect.result,
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
    }),
  ),
);

it.effect("a save that loses to the card closing deletes the value and says so", () =>
  withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "agent_stopped");
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      }),
    { closedFirst: true },
  ),
);

it.effect("a save whose record failed can be saved again", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const failed = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "record_failed");
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { failedRecords: 1 },
  ),
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(valuesOf(stored), []);
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(valuesOf(stored), []);
    }),
  ),
);

it.effect("a decline reports cancellation committed after reading the pending card", () =>
  Effect.gen(function* () {
    const beforeDispatch = yield* Deferred.make<void>();
    const resumeDispatch = yield* Deferred.make<void>();
    const card = { status: "pending" };
    yield* withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          const answer = yield* service
            .answer({ threadId, turnItemId, answer: { type: "decline" } })
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(beforeDispatch);
          assert.deepEqual(dispatched, []);
          card.status = "cancelled";
          yield* Deferred.succeed(resumeDispatch, undefined);
          assert.equal((yield* Fiber.join(answer)).reason, "agent_stopped");
          assert.equal(card.status, "cancelled");
        }),
      {
        card,
        beforeDecline: Deferred.succeed(beforeDispatch, undefined).pipe(
          Effect.andThen(Deferred.await(resumeDispatch)),
        ),
      },
    );
  }),
);

it.effect("traces and counts a saved answer without recording the provider path or value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "hobotnica_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: {
            type: "reference",
            reference: { provider: vault, reference: "fake://github/token" },
          },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.notInclude(recorded.join("\n"), "ghp_from_vault");
    assert.notInclude(recorded.join("\n"), "fake://github/token");
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.isTrue(Array.from(stored.keys()).every((name) => name.length < 100));
        const ref = Option.getOrThrow(
          yield* service.savedRef({ threadId: delegatedThreadId, turnItemId }),
        );
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect("refuses an answer once the agent that asked has stopped", () =>
  withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        const late = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.include(late.message, "has stopped");
        assert.deepEqual(valuesOf(stored), []);
        assert.equal(dispatched.length, 0);
      }),
    { runStatus: "completed" },
  ),
);

it.effect("a used value that cannot be deleted is not handed out", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        const failed = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
        assert.include(failed.message, "Could not use");
      }),
    { removeFails: true },
  ),
);

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

it.effect("a cleanup read failure preserves the answer and still sweeps expired entries", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-sweep-test-" });
    const id = "a".repeat(32);
    const fresh = `secret-request-${id}`;
    const expired = `secret-request-${"b".repeat(32)}`;
    const now = yield* Clock.currentTimeMillis;
    const stored = new Map<string, Uint8Array>();
    for (const [name, savedAt] of [
      [fresh, now],
      [expired, now - SECRET_FILE_TTL_MS - 1],
    ] as const) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ projectId, value: "answer", savedAt }),
      );
      stored.set(name, bytes);
      yield* fs.writeFile(path.join(directory, `${name}.bin`), bytes);
    }
    yield* withService(
      ({ service, removed }) =>
        Effect.gen(function* () {
          assert.deepEqual(removed, [expired]);
          assert.equal(
            yield* service.consume({ ref: SecretRef.make(`secret-ref:${id}`), projectId }),
            "answer",
          );
        }),
      { directory, initialStored: stored, failFirstReadOf: fresh },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(valuesOf(stored), []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(yield* service.saveToFile({ threadId, turnItemId }), { file });
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const answer = (values: Record<string, string>) =>
            service.answer({ threadId, turnItemId, answer: { type: "save", values } });
          // An older client answers with one secret; a partial answer is just as wrong.
          for (const wrong of [
            service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
            answer({ email: "qa@acme.dev" }),
            answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
          ]) {
            assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
          }
          assert.deepEqual(valuesOf(stored), []);
          // A failed record removes every field's value, not just the first.
          const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.deepEqual(valuesOf(stored), []);

          yield* answer({ email: "qa@acme.dev", password: "hunter2" });
          assert.include(dispatched.at(-1) as object, {
            secretStatus: "saved",
            delivery: "file",
            answerGeneration: 2,
          });
          assert.deepEqual((dispatched.at(-1) as { fields?: unknown }).fields, [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          assert.isTrue("files" in saved);
          const files = "files" in saved ? saved.files : {};
          assert.deepEqual(Object.keys(files), ["email", "password"]);
          assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
          assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        delivery: "file",
        directory,
        failedRecords: 1,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const loginFields = [
  { name: "login", label: "Login" },
  { name: "token", label: "Token" },
];

it.effect("validates plural references and resolves the whole set before saving", () => {
  const { state, layer: resolver } = fakeVault();
  const login = { provider: vault, reference: "fake://private-account/login" };
  const token = { provider: vault, reference: "fake://private-account/token" };
  state.values.set(login.reference, "sensitive-login");
  const decode = Schema.decodeUnknownExit(SecretRequestAnswerInput);
  const input = { threadId, turnItemId };
  for (const answer of [
    { type: "reference", references: {} },
    { type: "reference", reference: login, references: { login } },
    {
      type: "reference",
      references: Object.fromEntries(
        Array.from({ length: 9 }, (_, index) => [String(index), token]),
      ),
    },
  ])
    assert.isTrue(Exit.isFailure(decode({ ...input, answer })));

  return withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        const answer = (references: Record<string, typeof login>) =>
          service.answer({ ...input, answer: { type: "reference", references } });
        for (const wrong of [{ login }, { login, token, extra: token }, { login, other: token }]) {
          assert.equal((yield* answer(wrong).pipe(Effect.flip)).reason, "fields_mismatch");
        }
        const unreadable = yield* answer({ login, token }).pipe(Effect.flip);
        assert.equal(unreadable.reason, "reference_unreadable");
        assert.notInclude(unreadable.message, token.reference);
        assert.notInclude(JSON.stringify(unreadable), token.reference);
        assert.deepEqual(valuesOf(stored), []);
        assert.deepEqual(dispatched, []);
        state.values.set(token.reference, "sensitive-token");
        yield* answer({ login, token });
        for (const privateText of [
          login.reference,
          token.reference,
          "sensitive-login",
          "sensitive-token",
        ]) {
          assert.notInclude(JSON.stringify(dispatched), privateText);
        }
        const refs = yield* service.savedRefs(input);
        assert.deepEqual(Object.keys(refs), ["login", "token"]);
        assert.equal(yield* service.consume({ ref: refs.login!, projectId }), "sensitive-login");
        const replay = yield* service.savedRefs(input).pipe(Effect.flip);
        assert.equal(replay.reason, "ref_unavailable");
        assert.equal(yield* service.consume({ ref: refs.token!, projectId }), "sensitive-token");
      }),
    { fields: loginFields, delivery: "secretRef", resolver },
  );
});

it.effect(
  "a restart retires a partially written generation and retains an ambiguous committed save",
  () =>
    Effect.gen(function* () {
      const firstStored = yield* Deferred.make<void>();
      const card = { status: "pending" };
      const crashImage = yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            const writer = yield* service
              .answer({
                threadId,
                turnItemId,
                answer: { type: "save", values: { login: "old-login", token: "old-token" } },
              })
              .pipe(Effect.forkChild);
            yield* Deferred.await(firstStored);
            const crashImage = new Map(stored);
            assert.lengthOf(valuesOf(crashImage), 1);
            yield* Fiber.interrupt(writer);
            return crashImage;
          }),
        {
          card,
          fields: loginFields,
          delivery: "secretRef",
          afterCreate: Deferred.succeed(firstStored, undefined).pipe(Effect.andThen(Effect.never)),
        },
      );
      const [oldHandle] = [...crashImage.keys()].filter((key) => key !== "secret-request-salt");
      const input = { threadId, turnItemId };
      yield* withService(
        ({ service, stored, dispatched }) =>
          Effect.gen(function* () {
            const ref = SecretRef.make(`secret-ref:${oldHandle!.slice("secret-request-".length)}`);
            assert.equal(
              (yield* service.consume({ ref, projectId }).pipe(Effect.flip)).reason,
              "ref_unavailable",
            );
            yield* service.answer({
              ...input,
              answer: { type: "save", values: { login: "new-login", token: "new-token" } },
            });
            assert.include(dispatched.at(-1) as object, {
              secretStatus: "saved",
              answerGeneration: 2,
            });
            assert.isFalse(stored.has(oldHandle!));
          }),
        {
          initialStored: crashImage,
          card,
          fields: loginFields,
          delivery: "secretRef",
          commitThenFail: true,
        },
      );
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const refs = yield* service.savedRefs(input);
            assert.equal(yield* service.consume({ ref: refs.login!, projectId }), "new-login");
            assert.equal(yield* service.consume({ ref: refs.token!, projectId }), "new-token");
          }),
        { initialStored: crashImage, card, fields: loginFields, delivery: "secretRef" },
      );
    }),
);

it.effect("server startup unlinks orphan and committed request temp files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "secret-recover-test-" });
    const directory = path.join(root, "secrets");
    const card = { status: "pending" };
    const options = {
      realStoreDirectory: directory,
      card,
      fields: loginFields,
      delivery: "secretRef",
    } as const;
    const input = { threadId, turnItemId };
    const refs = yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            ...input,
            answer: { type: "save", values: { login: "account", token: "credential" } },
          });
          return yield* service.savedRefs(input);
        }),
      options,
    );
    const committed = path.join(
      directory,
      `secret-request-${refs.login!.slice("secret-ref:".length)}.bin`,
    );
    const linked = `${committed}.12345678-1234-4234-8234-123456789abc.tmp`;
    const orphan = path.join(
      directory,
      "secret-request-" + "a".repeat(32) + ".bin.12345678-1234-4234-8234-123456789abc.tmp",
    );
    const unrelated = path.join(
      directory,
      "owner-token.bin.12345678-1234-4234-8234-123456789abc.tmp",
    );
    yield* fs.link(committed, linked);
    yield* fs.writeFileString(orphan, "uncommitted", { mode: 0o600 });
    yield* fs.writeFileString(unrelated, "unrelated", { mode: 0o600 });

    yield* Effect.gen(function* () {
      yield* holdServerOwnershipLock(path.join(root, "server-runtime.json"));
      yield* ServerSecretStore.recoverRequestTemps(directory);
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.WorkingDirectory, root),
    );

    assert.isFalse(yield* fs.exists(orphan));
    assert.isFalse(yield* fs.exists(linked));
    assert.isTrue(yield* fs.exists(unrelated));
    assert.include(yield* fs.readFileString(committed), "account");
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* service.savedRefs(input), refs);
          yield* service.revokeThreadSecrets(threadId, Effect.succeed(true));
        }),
      options,
    );
    assert.isFalse(yield* fs.exists(committed));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("expiry, settlement, and consumption serialize behind an in-progress answer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-revoke-test-" });
    const firstStored = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const rechecked = yield* Deferred.make<void>();
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          const writer = yield* service
            .answer({
              threadId,
              turnItemId,
              answer: { type: "save", values: { login: "login", token: "token" } },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(firstStored);
          const [name] = [...stored.keys()].filter((name) =>
            /^secret-request-[0-9a-f]{32}$/.test(name),
          );
          yield* fs.writeFileString(path.join(directory, `${name!}.bin`), "");
          yield* TestClock.adjust("25 hours");
          assert.isTrue(stored.has(name!));
          const ref = SecretRef.make(`secret-ref:${name!.slice("secret-request-".length)}`);
          const cleanup = yield* service
            .revokeThreadSecrets(
              threadId,
              Deferred.succeed(rechecked, undefined).pipe(Effect.as(true)),
            )
            .pipe(Effect.forkChild({ startImmediately: true }));
          const consumer = yield* service
            .consume({ ref, projectId })
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
          assert.isFalse(yield* Deferred.isDone(rechecked));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(writer);
          yield* Fiber.join(cleanup);
          assert.equal((yield* Fiber.join(consumer)).reason, "ref_unavailable");
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        directory,
        fields: loginFields,
        delivery: "secretRef",
        afterCreate: Deferred.succeed(firstStored, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("two racing answers to a fields card never mix their values", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const answer = (who: string) =>
            service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", values: { email: `${who}@acme.dev`, password: `${who}-pw` } },
            });
          const results = yield* Effect.forEach([answer("a"), answer("b")], Effect.result, {
            concurrency: "unbounded",
          });
          assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          const files = "files" in saved ? saved.files : {};
          const email = yield* fs.readFileString(files.email ?? "");
          const password = yield* fs.readFileString(files.password ?? "");
          assert.equal(password, `${email.split("@")[0]}-pw`);
        }),
      {
        delivery: "file",
        directory,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields answer interrupted between two values keeps neither", () =>
  Effect.gen(function* () {
    const firstStored = yield* Deferred.make<void>();
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          const fiber = yield* service
            .answer({
              threadId,
              turnItemId,
              answer: { type: "save", values: { email: "a@acme.dev", password: "a-pw" } },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(firstStored);
          yield* Fiber.interrupt(fiber);
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        afterCreate: Deferred.succeed(firstStored, undefined).pipe(Effect.andThen(Effect.never)),
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }),
);

it.effect("a failed file write keeps the value, so the request can retry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token" },
          });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          const name = ref.slice("secret-ref:".length);
          // A non-empty directory where the partial file goes makes the write fail.
          const partial = path.join(directory, "files", `${name}.partial`);
          yield* fs.makeDirectory(path.join(partial, "block"), { recursive: true });
          const failed = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(failed.reason, "store_failed");
          yield* fs.remove(partial, { recursive: true });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(yield* fs.readFileString(file), "cf_token");
        }),
      { delivery: "file", directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a file is not delivered while its stored copy cannot be removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token" },
          });
          const first = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(first.reason, "consume_failed");
          // A retry finds the file but still will not hand it out until the removal works.
          const retried = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(retried.reason, "consume_failed");
        }),
      { delivery: "file", directory, removeFails: true },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret the card promised to keep from the agent is never written to a file", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
      assert.equal(refused.reason, "not_a_file_request");
      assert.isTrue(valuesOf(stored).some((value) => value.includes("ghp_secret")));
    }),
  ),
);

it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const file = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-1",
            value: pasted,
          });
          assert.equal(path.dirname(file), path.join(directory, "files"));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal(yield* fs.readFileString(file), pasted);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // No card and no stored copy: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);
          // A retry with the same key gets the same file, unchanged even if the value differs.
          assert.equal(
            yield* service.savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              value: "other",
            }),
            file,
          );
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          const other = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-2",
            value: "x",
          });
          assert.notEqual(other, file);
          const otherSession = yield* service.savePasted({
            threadId,
            requestNamespace: "session-b",
            requestKey: "key-1",
            value: "y",
          });
          assert.notEqual(otherSession, file);
          assert.equal(yield* fs.readFileString(file), pasted);
          // Its name is not a ref to the value.
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }).pipe(Effect.withTracer(tracer)),
      { directory },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a pasted secret keeps its exact bytes from the tool input to the file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const pasted = "  pa ss\tword\t ";
    const input = yield* decodeSecretInput({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: pasted,
    });
    assert.equal(input.value, pasted);
    const empty = decodeSecretInputExit({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: "",
    });
    assert.isTrue(Exit.isFailure(empty));
    for (const url of ["https://?state=x", "javascript:alert(1)"]) {
      assert.isTrue(
        Exit.isFailure(decodeSecretInputExit({ label: "Code", reason: "Sign in.", url })),
        url,
      );
    }
    const file = yield* withService(
      ({ service }) =>
        service.savePasted({
          threadId,
          requestNamespace: "session-a",
          requestKey: "key-1",
          value: input.value!,
        }),
      { directory },
    );
    assert.equal(yield* fs.readFileString(file), pasted);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["missing", "expired", "stage", "publish"] as const)(
  "a %s second field leaves no published files and keeps live sources",
  (issue) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-batch-test-" });
      const filesDir = path.join(directory, "files");
      let failRenameOf: string | undefined;
      const fileSystem = {
        ...fs,
        rename: (from: string, to: string) =>
          to === failRenameOf
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                }),
              )
            : fs.rename(from, to),
      };
      const input = { threadId, turnItemId };
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer({
              ...input,
              answer: { type: "save", values: { login: "account", token: "credential" } },
            });
            const [first, second] = [...stored.keys()].filter((name) =>
              /^secret-request-[0-9a-f]{32}$/.test(name),
            ) as [string, string];
            const fileFor = (name: string) =>
              path.join(filesDir, name.slice("secret-request-".length));
            const partial = `${fileFor(second)}.partial`;
            const original = stored.get(second)!;
            if (issue === "missing") stored.delete(second);
            if (issue === "expired") {
              const entry = JSON.parse(new TextDecoder().decode(original));
              stored.set(
                second,
                new TextEncoder().encode(
                  JSON.stringify({ ...entry, savedAt: entry.savedAt - SECRET_FILE_TTL_MS - 1 }),
                ),
              );
            }
            if (issue === "stage")
              yield* fs.makeDirectory(path.join(partial, "block"), { recursive: true });
            if (issue === "publish") failRenameOf = fileFor(second);
            assert.equal(
              (yield* service.saveToFile(input).pipe(Effect.flip)).reason,
              issue === "missing"
                ? "ref_unavailable"
                : issue === "expired"
                  ? "ref_expired"
                  : "store_failed",
            );
            assert.isFalse(yield* fs.exists(fileFor(first)));
            assert.isFalse(yield* fs.exists(fileFor(second)));
            assert.isFalse(yield* fs.exists(`${fileFor(first)}.partial`));
            assert.isTrue(stored.has(first));
            if (issue === "stage" || issue === "publish")
              assert.equal(stored.get(second), original);
            if (issue === "stage") yield* fs.remove(partial, { recursive: true });
            assert.isFalse(yield* fs.exists(partial));
            failRenameOf = undefined;
            stored.set(second, original);
            assert.deepEqual(yield* service.saveToFile(input), {
              files: { login: fileFor(first), token: fileFor(second) },
            });
            assert.isFalse(stored.has(first));
            assert.isFalse(stored.has(second));
          }),
        { delivery: "file", directory, fields: loginFields, fileSystem },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["expired", "missing"] as const)(
  "file replay rejects a %s member before the sweep",
  (issue) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-replay-test-" });
      const now = 2 * SECRET_FILE_TTL_MS;
      yield* TestClock.setTime(now);
      const input = { threadId, turnItemId };
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              ...input,
              answer: { type: "save", values: { login: "account", token: "credential" } },
            });
            const saved = yield* service.saveToFile(input);
            if (!("files" in saved)) return assert.fail("expected field files");
            const { login, token } = saved.files;
            if (issue === "expired") {
              const time = (now - SECRET_FILE_TTL_MS) / 1000;
              yield* fs.utimes(token!, time, time);
              assert.deepEqual(yield* service.saveToFile(input), saved);
              yield* TestClock.adjust("1 second");
              assert.isTrue(yield* fs.exists(token!));
            } else {
              yield* fs.remove(token!);
            }
            assert.equal(
              (yield* service.saveToFile(input).pipe(Effect.flip)).reason,
              issue === "expired" ? "ref_expired" : "ref_unavailable",
            );
            assert.isFalse(yield* fs.exists(login!));
            assert.isFalse(yield* fs.exists(token!));
          }),
        { delivery: "file", directory, fields: loginFields },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "file replay preserves a fresh published field and completes missing fields from live sources",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-mixed-replay-" });
      const filesDir = path.join(directory, "files");
      const now = 2 * SECRET_FILE_TTL_MS;
      yield* TestClock.setTime(now);
      const input = { threadId, turnItemId };
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer({
              ...input,
              answer: { type: "save", values: { login: "account", token: "credential" } },
            });
            const [first, second] = [...stored.keys()].filter((name) =>
              /^secret-request-[0-9a-f]{32}$/.test(name),
            ) as [string, string];
            const loginFile = path.join(filesDir, first.slice("secret-request-".length));
            const tokenFile = path.join(filesDir, second.slice("secret-request-".length));
            yield* fs.makeDirectory(filesDir, { recursive: true, mode: 0o700 });
            yield* fs.writeFileString(loginFile, "account", { mode: 0o600 });
            const fresh = now / 1000;
            yield* fs.utimes(loginFile, fresh, fresh);
            stored.delete(first);

            const saved = yield* service.saveToFile(input);
            assert.deepEqual(saved, { files: { login: loginFile, token: tokenFile } });
            assert.equal(yield* fs.readFileString(loginFile), "account");
            assert.equal(yield* fs.readFileString(tokenFile), "credential");
            assert.isFalse(stored.has(second));
          }),
        { delivery: "file", directory, fields: loginFields },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("pasted-file replay rejects and removes an expired file before the sweep", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-pasted-replay-" });
    const now = 2 * SECRET_FILE_TTL_MS;
    yield* TestClock.setTime(now);
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const params = {
            threadId,
            requestNamespace: "session-a",
            requestKey: "pasted-expiry-key",
            value: "ephemeral-token",
          };
          const file = yield* service.savePasted(params);
          const time = (now - SECRET_FILE_TTL_MS) / 1000;
          yield* fs.utimes(file, time, time);
          assert.equal(yield* service.savePasted(params), file);
          yield* TestClock.adjust("1 second");
          assert.isTrue(yield* fs.exists(file));
          const expired = yield* service.savePasted(params).pipe(Effect.flip);
          assert.equal(expired.reason, "ref_expired");
          assert.isFalse(yield* fs.exists(file));
        }),
      { directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("settlement removes durably owned files and leaves other owners and symlinks alone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-settle-test-" });
    const otherThreadId = ThreadId.make("other-thread");
    const { file, symlink, other } = yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const paste = (owner: ThreadId, requestKey: string) =>
            service.savePasted({
              threadId: owner,
              requestNamespace: "session",
              requestKey,
              value: "private",
            });
          const file = yield* paste(threadId, "handoff");
          const symlink = yield* paste(threadId, "replaced");
          const other = yield* paste(otherThreadId, "handoff");
          return { file, symlink, other };
        }),
      { directory },
    );
    yield* fs.remove(symlink);
    yield* fs.symlink(other, symlink);
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          assert.equal(yield* fs.readFileString(file), "private");
          yield* service.revokeThreadSecrets(threadId, Effect.succeed(false));
          assert.isTrue(yield* fs.exists(file));
          yield* service.revokeThreadSecrets(threadId, Effect.succeed(true));
          assert.isFalse(yield* fs.exists(file));
          assert.equal((yield* fs.lstat(symlink)).type, "SymbolicLink");
          assert.equal(yield* fs.readFileString(other), "private");
          assert.equal(path.dirname(other), path.join(directory, "files"));
          yield* service.revokeThreadSecrets(threadId, Effect.succeed(true));
        }),
      { directory, runStatus: "completed" },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a pasted secret is refused without a secrets directory", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const failed = yield* service
        .savePasted({ threadId, requestNamespace: "session-a", requestKey: "key-1", value: "4829" })
        .pipe(Effect.flip);
      assert.equal(failed.reason, "store_failed");
    }),
  ),
);
