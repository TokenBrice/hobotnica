import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { McpSchema } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { answered, askApproval, McpClientInput } from "./McpClientInput.ts";

it.effect("consumes an ACP reply without trusting approval the adapter cannot show", () =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const threadId = ThreadId.make("thread:acp");
    const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
    const key = "push-hooks";
    const message = "Run push hooks?";
    const state = "digest";
    const context = {
      clientId: 1,
      protocolVersion: "2026-07-28",
      clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
    };
    yield* Effect.gen(function* () {
      expect(
        yield* askApproval({ key, message, state }).pipe(
          Effect.provideService(McpSchema.McpRequestContext, context),
        ),
      ).toBe("unavailable");
      expect(yield* Ref.get(request)).toBeUndefined();
      expect(yield* sessions.findApprovalRequest(threadId, message)).toBeUndefined();
      const id = yield* sessions.recordApprovalRequest(threadId, { message, state });
      yield* sessions.answerApprovalRequests(threadId, message, true);
      const reply = answered(key).pipe(
        Effect.provideService(McpSchema.McpRequestContext, {
          ...context,
          requestState: `${state} request=${id}`,
          inputResponses: { [key]: { action: "accept" } },
        }),
      );
      expect(yield* reply).toEqual({ state, answer: "unconfirmed" });
      expect(yield* reply.pipe(Effect.provideService(McpClientInput, { request }))).toEqual({
        state,
        answer: "unconfirmed",
      });
      expect(yield* sessions.findApprovalRequest(threadId, message)).toBeUndefined();
    }).pipe(
      Effect.provideService(McpClientInput, { request, sessions }),
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        requestNamespace: "test",
        capabilities: new Set(["pull-requests"] as const),
        issuedAt: 0,
        thread: {
          threadId,
          providerInstanceId: ProviderInstanceId.make("acp"),
          providerSessionId: "acp",
        },
        client: undefined,
      }),
    );
  }).pipe(Effect.provide(McpProviderSessions.layer)),
);
