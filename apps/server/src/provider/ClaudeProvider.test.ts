import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import { ClaudeSettings } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { probeClaudeCapabilities } from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

const gatewayProbe = Effect.fnUntraced(function* (gatewayEnv: Record<string, string> = {}) {
  let abortSignal: AbortSignal | undefined;
  const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
    abortSignal = options?.abortController?.signal;
    return {
      initializationResult: async () => ({
        account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
        commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
        models: [{ value: "gateway/claude-relay", displayName: "Relay", description: "" }],
      }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
        new Promise((_, reject) => reject(new Error("usage unavailable"))),
    } as ReturnType<typeof ClaudeSdk.query>;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
  const fileSystem = yield* FileSystem.FileSystem;
  const configDir = yield* fileSystem.makeTempDirectoryScoped();
  // Claude Code also reads these from settings.json, which is where gateway users set them.
  yield* fileSystem.writeFileString(
    `${configDir}/settings.json`,
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://gateway.example",
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        ...gatewayEnv,
      },
    }),
  );
  const owner = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(owner, exit));
  yield* probeClaudeCapabilities(yield* decodeClaudeSettings({ binaryPath: "claude" }), {
    PATH: (yield* HostProcess.Environment).PATH,
    CLAUDE_CONFIG_DIR: configDir,
  }).pipe(Scope.provide(owner));
  return { owner, aborted: () => abortSignal?.aborted };
});

it.effect("waits at most a minute for a configured gateway discovery timeout", () =>
  Effect.gen(function* () {
    const { aborted } = yield* gatewayProbe({
      CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: "86400000",
    });
    yield* TestClock.adjust("59 seconds");
    assert.equal(aborted(), false);
    yield* TestClock.adjust("1 second");
    assert.equal(aborted(), true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops a lingering gateway probe when its owner closes", () =>
  Effect.gen(function* () {
    const { owner, aborted } = yield* gatewayProbe();
    assert.equal(aborted(), false);
    yield* Scope.close(owner, Exit.void);
    assert.equal(aborted(), true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
