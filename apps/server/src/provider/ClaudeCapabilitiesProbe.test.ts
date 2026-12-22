import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@hobotnica/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  spawnClaudeProbeThroughEnv,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

const probeOptions = (managedMcpServerNames: ReadonlyArray<string> | undefined) =>
  buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpServerNames,
    spawnVia: undefined,
  });

it("starts no MCP server, with or without an administrator's managed-mcp.json", () => {
  const plain = probeOptions(undefined);
  assert.equal(plain.strictMcpConfig, true);
  assert.deepEqual(plain.settings, { disableAllHooks: true });

  const managed = probeOptions(["corp", "wiki"]);
  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(managed.strictMcpConfig, undefined);
  assert.deepEqual(managed.settings, {
    disableAllHooks: true,
    deniedMcpServers: [{ serverName: "corp" }, { serverName: "wiki" }],
  });
  assert.deepEqual(managed.mcpServers, {});
  assert.equal(managed.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect.each([
  { name: "a plain file", contents: '{"mcpServers":{"corp":{"command":"corp-mcp"}}}' },
  { name: "a byte order mark", contents: '\uFEFF{"mcpServers":{"corp":{"command":"corp-mcp"}}}' },
])("denies the servers named in managed-mcp.json when it probes: $name", ({ contents }) =>
  Effect.gen(function* () {
    let settings: unknown;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      settings = options?.settings;
      return {
        initializationResult: async () => ({ account: {}, commands: [], models: [] }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
          new Promise((_, reject) => reject(new Error("usage unavailable"))),
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped();
    const isManagedConfig = (file: string) => file.endsWith("managed-mcp.json");
    yield* probeClaudeCapabilities(yield* decodeClaudeSettings({ binaryPath: "claude" }), {
      PATH: (yield* HostProcess.Environment).PATH,
      CLAUDE_CONFIG_DIR: configDir,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (file) => (isManagedConfig(file) ? Effect.succeed(true) : fileSystem.exists(file)),
        readFileString: (file, encoding) =>
          isManagedConfig(file)
            ? Effect.succeed(contents)
            : fileSystem.readFileString(file, encoding),
      }),
    );
    assert.deepEqual(settings, {
      disableAllHooks: true,
      deniedMcpServers: [{ serverName: "corp" }],
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { reason: "unreadable", contents: undefined },
  { reason: "malformed", contents: '{"mcpServers":{"corp":{"command":"corp-secret"}' },
  { reason: "malformed", contents: '{"servers":{"corp":{"command":"corp-secret"}}}' },
  { reason: "rejectedServerName", contents: '{"mcpServers":{"corp":{}," wiki":{}}}' },
  { reason: "rejectedServerName", contents: '{"mcpServers":{"corp":{},"":{}}}' },
] as const)(
  "skips the probe when managed-mcp.json is $reason: $contents",
  ({ reason, contents }) => {
    const warnings: Array<unknown> = [];
    return Effect.gen(function* () {
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
        throw new Error("The probe must not start Claude.");
      });
      query.mockClear();
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const isManagedConfig = (file: string) => file.endsWith("managed-mcp.json");
      const settings = yield* decodeClaudeSettings({ binaryPath: "claude" });
      const environment = {
        PATH: (yield* HostProcess.Environment).PATH,
        CLAUDE_CONFIG_DIR: directory,
      };
      const managedFileSystem: FileSystem.FileSystem = {
        ...fileSystem,
        exists: (file) => (isManagedConfig(file) ? Effect.succeed(true) : fileSystem.exists(file)),
        readFileString: (file, encoding) =>
          !isManagedConfig(file)
            ? fileSystem.readFileString(file, encoding)
            : contents === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readFileString",
                  }),
                )
              : Effect.succeed(contents),
      };
      const managed = Effect.provideService(FileSystem.FileSystem, managedFileSystem);

      const failure = yield* probeClaudeCapabilities(settings, environment).pipe(
        managed,
        Effect.flip,
      );
      assert.deepInclude(failure, { _tag: "ClaudeManagedMcpConfigError", reason });
      assert.lengthOf(warnings, 1);
      assert.include(JSON.stringify(warnings), reason);
      assert.notInclude(JSON.stringify(warnings), "corp-secret");

      // Pending would make clients rescan until an administrator fixes the file.
      const snapshot = yield* probeClaudeWorkspaceSnapshot(
        settings,
        { skills: [], slashCommands: [] } as unknown as ServerProvider,
        directory,
        environment,
      ).pipe(managed);
      assert.strictEqual(snapshot.slashCommandsPending, false);
      assert.equal(query.mock.calls.length, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ]),
        ),
      ),
    );
  },
);

// A shell trampoline would not do: dash drops the exported function, and the launcher exits 127.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "starts a Bash launcher that calls an exported function in the probe's workspace",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      yield* fileSystem.writeFileString(`${workspace}/claude`, '#!/bin/bash\nt3_launch "$@"\n');
      yield* fileSystem.chmod(`${workspace}/claude`, 0o755);
      const child = spawnClaudeProbeThroughEnv({
        command: "claude",
        args: ["--probe"],
        cwd: workspace,
        env: { PATH: `.:${hostPath}`, "BASH_FUNC_t3_launch%%": '() { echo "$PWD $@"; }' },
        // @effect-diagnostics-next-line abortControllerInEffect:off - The launcher exits on its own.
        signal: new AbortController().signal,
      });
      assert.deepEqual(child.spawnargs.slice(0, 3), ["/usr/bin/env", "-C", workspace]);
      const output = yield* Effect.promise(() => child.stdout.setEncoding("utf8").toArray());
      assert.equal(output.join(""), `${workspace} --probe\n`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a deleted worktree's scan as finished, not pending", () =>
  Effect.gen(function* () {
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({}),
      { skills: [], slashCommands: [] } as unknown as ServerProvider,
      "/nonexistent/t3-deleted-worktree",
      { HOME: "/nonexistent/t3-home" },
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the probe subprocess alive while gateway model discovery can finish", () =>
  Effect.gen(function* () {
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
        },
      }),
    );
    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { PATH: (yield* HostProcess.Environment).PATH, CLAUDE_CONFIG_DIR: configDir },
    );
    assert.deepEqual(
      capabilities.models?.map((model) => model.value),
      ["gateway/claude-relay"],
    );
    assert.equal(abortSignal?.aborted, false);
    yield* TestClock.adjust("3 seconds");
    assert.equal(abortSignal?.aborted, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
