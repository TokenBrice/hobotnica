import { assert, it } from "@effect/vitest";
import {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { providerSessionRecord, providerThreadRecord } from "./adapterSession.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const providerSessionId = ProviderSessionId.make("session");

// Drivers own their capabilities; only the session record's own fields matter here.
const { capabilities: _capabilities, ...sessionFields } = OrchestrationV2ProviderSession.fields;
const StoredSession = Schema.Struct(sessionFields);
const encodeSession = Schema.encodeEffect(StoredSession);
const decodeSession = Schema.decodeUnknownEffect(StoredSession);
const encodeThread = Schema.encodeEffect(OrchestrationV2ProviderThread);
const decodeThread = Schema.decodeUnknownEffect(OrchestrationV2ProviderThread);

it.effect("a live provider thread record equals its stored copy", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const record = providerThreadRecord({
      id: ProviderThreadId.make("provider-thread"),
      driver,
      providerInstanceId,
      providerSessionId,
      appThreadId: ThreadId.make("thread"),
      nativeThreadId: "native",
      createdAt: now,
      updatedAt: now,
    });
    assert.deepEqual(record, yield* decodeThread(yield* encodeThread(record)));
    assert.deepInclude(record, {
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: null,
    });
  }),
);

it.effect("a live provider session record includes every field its stored copy defaults", () =>
  Effect.gen(function* () {
    const record = providerSessionRecord({
      driver,
      capabilities: {} as OrchestrationV2ProviderSession["capabilities"],
      providerSessionId,
      providerInstanceId,
      cwd: "/workspace",
      model: "gpt-5",
      now: yield* DateTime.now,
    });
    const { capabilities: _recordCapabilities, ...live } = record;
    assert.deepEqual(live, yield* decodeSession(yield* encodeSession(live)));
    assert.deepEqual(record.extensionStatuses, []);
  }),
);
