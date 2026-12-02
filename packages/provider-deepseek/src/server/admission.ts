import type { AcpSharedPoolKey } from "@hobotnica/provider-acp/server/AcpSharedProcessPool";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AcpTransportError } from "effect-acp/errors";
import { deepSeekPolicy, type DeepSeekPolicy } from "./overlays.ts";
import { isUsageId, makeDeepSeekUsage } from "./usage.ts";

const isSlotReady = Schema.is(
  Schema.Struct({
    kind: Schema.Literal("slot_ready"),
    version: Schema.Literal(1),
    policy: Schema.String,
    preset: Schema.String,
    gateActive: Schema.Boolean,
    incarnation: Schema.optionalKey(Schema.Unknown),
  }),
);
const SessionPolicyFrame = Schema.Struct({
  kind: Schema.Literal("session_policy"),
  sessionId: Schema.String,
  preset: Schema.String,
  sandbox: Schema.String,
  approval: Schema.String,
  gateActive: Schema.Boolean,
});
const isSessionPolicy = Schema.is(SessionPolicyFrame);
const pendingTtlMs = 90_000;
const maxTrackedSessions = 256;

const policyError = (detail: string) => new AcpTransportError({ detail, cause: undefined });

export function deepSeekAdmission(
  policy: DeepSeekPolicy,
  enableUsagePatchPlugin = false,
): NonNullable<AcpSharedPoolKey["sideband"]> {
  const expected = deepSeekPolicy(policy);
  return {
    compatibilityKey: enableUsagePatchPlugin ? "deepseek-policy-v3+usage-v3" : "deepseek-policy-v3",
    make: () => {
      const usage = enableUsagePatchPlugin ? makeDeepSeekUsage() : undefined;
      const ready = Deferred.makeUnsafe<void, AcpTransportError>();
      const pending = new Map<
        string,
        {
          expiresAt: number;
          frame: Deferred.Deferred<typeof SessionPolicyFrame.Type>;
        }
      >();
      const admitted = new Set<string>();
      // FD 3 carries no activation generation; a closed or rejected ID cannot reopen here.
      const abandoned = new Set<string>();
      let readyReceived = false;
      const matches = (frame: typeof SessionPolicyFrame.Type) =>
        frame.preset === expected.preset &&
        frame.sandbox === expected.sandbox &&
        frame.approval === expected.approval &&
        frame.gateActive === expected.gateActive;
      const mismatched = () =>
        policyError("DeepSeek reported a session policy that does not match the requested pool.");
      const getSession = Effect.fnUntraced(function* (sessionId: string) {
        const now = yield* Clock.currentTimeMillis;
        for (const [id, entry] of pending) {
          if (entry.expiresAt <= now) pending.delete(id);
        }
        const existing = pending.get(sessionId);
        if (existing !== undefined) return existing.frame;
        if (pending.size >= maxTrackedSessions) return undefined;
        const frame = Deferred.makeUnsafe<typeof SessionPolicyFrame.Type>();
        pending.set(sessionId, { expiresAt: now + pendingTtlMs, frame });
        return frame;
      });
      const wait = <A, E>(frame: Deferred.Deferred<A, E>, detail: string) =>
        Deferred.await(frame).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.fail(policyError(detail)),
          }),
        );

      return {
        ...(usage === undefined
          ? {}
          : { skipMalformedFrames: true, beginPromptUsage: usage.beginPrompt }),
        onFrame: Effect.fn("DeepSeek.policyFrame")(function* (frame) {
          if (
            isSlotReady(frame) &&
            !readyReceived &&
            frame.policy === policy &&
            frame.preset === expected.preset &&
            frame.gateActive === expected.gateActive
          ) {
            readyReceived = true;
            if (isUsageId(frame.incarnation)) usage?.setIncarnation(frame.incarnation);
            yield* Deferred.succeed(ready, undefined);
            return;
          }
          if (usage !== undefined) {
            const kind =
              typeof frame === "object" && frame !== null && "kind" in frame
                ? frame.kind
                : undefined;
            if (kind !== "slot_ready" && kind !== "session_policy") {
              usage.onFrame(frame);
              return;
            }
          }
          if (!readyReceived || !isSessionPolicy(frame) || frame.sessionId.length === 0) {
            return yield* policyError("DeepSeek sent an invalid policy sideband frame.");
          }
          if (abandoned.has(frame.sessionId)) return;
          if (admitted.has(frame.sessionId)) {
            if (!matches(frame)) return yield* mismatched();
            return;
          }
          const session = yield* getSession(frame.sessionId);
          if (session === undefined)
            return yield* policyError("DeepSeek policy admission is full.");
          if (!(yield* Deferred.succeed(session, frame)) && !matches(frame)) {
            return yield* mismatched();
          }
        }),
        awaitSlotReady: wait(ready, "DeepSeek did not confirm its slot policy on FD 3."),
        awaitSessionAdmitted: Effect.fn("DeepSeek.admitSession")(function* (sessionId) {
          if (abandoned.has(sessionId))
            return yield* policyError(
              "DeepSeek reused a session ID whose previous admission ended.",
            );
          const session = yield* getSession(sessionId);
          if (session === undefined)
            return yield* policyError("DeepSeek policy admission is full.");
          return yield* wait(session, "DeepSeek did not confirm the session policy on FD 3.").pipe(
            Effect.flatMap((frame) =>
              Effect.suspend(() => {
                if (!matches(frame)) return Effect.fail(mismatched());
                if (admitted.size >= maxTrackedSessions)
                  return Effect.fail(policyError("DeepSeek policy admission is full."));
                admitted.add(sessionId);
                return Effect.void;
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                pending.delete(sessionId);
              }),
            ),
          );
        }),
        canResume: (sessionId) => !abandoned.has(sessionId),
        abandon: (sessionId) =>
          Effect.sync(() => {
            pending.delete(sessionId);
            admitted.delete(sessionId);
            abandoned.add(sessionId);
            usage?.abandon(sessionId);
            return abandoned.size >= maxTrackedSessions;
          }),
      };
    },
  };
}
