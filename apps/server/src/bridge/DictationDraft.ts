import { DictationDraftInput, type DictationDraftMode, type ThreadId } from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as CockpitUiCommandHub from "./CockpitUiCommandHub.ts";
import { makeDraftToken, resolveDraftThread } from "./draftBridge.ts";
import { sanitizeExternalText } from "./externalText.ts";

export const DICTATION_DRAFT_PATH = "/api/integrations/dictation/draft";
export const DICTATION_DRAFT_MAX_BYTES = 32 * 1024;
const decodeDraft = Schema.decodeUnknownEffect(Schema.fromJsonString(DictationDraftInput));

type DictationDraftResult =
  | {
      readonly ok: true;
      readonly status: "delivered";
      readonly threadId: ThreadId | null;
      readonly mode: typeof DictationDraftMode.Type;
    }
  | { readonly ok: false; readonly status: 400 | 404 | 409 | 503; readonly error: string };

export class DictationDraft extends Context.Service<
  DictationDraft,
  {
    readonly isVoiceControlEnabled: Effect.Effect<boolean>;
    readonly isEnabled: Effect.Effect<boolean>;
    readonly verifyToken: (bearer: string) => Effect.Effect<boolean>;
    readonly receive: (body: string) => Effect.Effect<DictationDraftResult>;
  }
>()("hobotnica/bridge/DictationDraft") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const commands = yield* CockpitUiCommandHub.CockpitUiCommandHub;
  const token = yield* makeDraftToken("dictation-bridge-token");
  const isEnabled = settings.getSettings.pipe(
    Effect.map((value) => value.voice.externalDictationBridgeEnabled === true),
    Effect.orElseSucceed(() => false),
  );

  const isVoiceControlEnabled = settings.getSettings.pipe(
    Effect.map((value) => value.voice.enabled === true),
    Effect.orElseSucceed(() => false),
  );
  const ensureWhenEnabled = Effect.gen(function* () {
    if (!(yield* isEnabled) && !(yield* isVoiceControlEnabled)) return;
    yield* token.ensureToken;
    if (token.readToken() === null) {
      yield* Effect.logWarning("Dictation bridge token is unavailable or unsafe.");
    }
  });
  const changes = yield* settings.subscribeChanges;
  yield* ensureWhenEnabled;
  yield* forkParked(
    changes.pipe(
      Stream.map((value) => value.voice.externalDictationBridgeEnabled || value.voice.enabled),
      Stream.changes,
      Stream.runForEach((enabled) => (enabled ? ensureWhenEnabled : Effect.void)),
    ),
  );

  const verifyToken = Effect.fn("DictationDraft.verifyToken")(function* (bearer: string) {
    if (token.readToken() === null) {
      yield* ensureWhenEnabled;
    }
    return yield* token.verifyToken(bearer);
  });

  const receive = Effect.fn("DictationDraft.receive")(function* (
    body: string,
  ): Effect.fn.Return<DictationDraftResult> {
    const decoded = yield* decodeDraft(body).pipe(Effect.orElseSucceed(() => null));
    if (decoded === null) return { ok: false, status: 400, error: "invalid_request" };
    const text = sanitizeExternalText(decoded.text, DICTATION_DRAFT_MAX_BYTES, true);
    if (text.trim() === "" || Buffer.byteLength(text, "utf8") > DICTATION_DRAFT_MAX_BYTES) {
      return { ok: false, status: 400, error: "invalid_request" };
    }
    let threadId: ThreadId | null = null;
    if (decoded.threadId !== undefined) {
      const thread = yield* resolveDraftThread(projections, decoded.threadId);
      if (!thread.ok) return thread;
      threadId = thread.id;
    }
    const mode = decoded.mode ?? "append";
    const delivered = yield* commands.dispatchDictation({
      type: "insertDictation",
      source: "external_dictation",
      targetThreadId: threadId,
      text,
      mode,
      receivedAt: DateTime.formatIso(yield* DateTime.now),
    });
    if (!delivered) return { ok: false, status: 503, error: "cockpit_unavailable" };
    return { ok: true, status: "delivered", threadId, mode };
  });

  return DictationDraft.of({ isEnabled, isVoiceControlEnabled, verifyToken, receive });
});

export const layer = Layer.effect(DictationDraft, make);
