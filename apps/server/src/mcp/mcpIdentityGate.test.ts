import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  extractMcpToolCallIdentity,
  type AcpToolCallState,
} from "@hobotnica/provider-acp/server/runtimeModel";
import { resolveHobotnicaMcpToolId } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import {
  HISTORICAL_MCP_TOOL_NAMES,
  KNOWN_HOBOTNICA_TOOLS,
  MCP_SERVER_ID,
} from "@hobotnica/shared/mcpIdentity";
import type * as EffectAcpSchema from "effect-acp/compat";
import { describe, expect, it } from "@effect/vitest";
import { McpProviderSessions } from "@hobotnica/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpServer } from "effect/ai";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { GitManager } from "../git/GitManager.ts";
import { IssueService } from "../issue/IssueService.ts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import {
  CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD,
  CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.mcp.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { WorktreeSetupRunner } from "../project/WorktreeSetupRunner.ts";
import { DocumentText } from "../provider/DocumentText.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { antigravityPermissionDisposition } from "../provider/acp/AntigravityAcpSupport.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { ServerSecretStore } from "../security/ServerSecretStore.ts";
import { layerTest as layerTestSettings } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { SERVER_MCP_TOOLKITS, layerInProcessMcpServer } from "./McpHttpServer.testkit.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { layerTestSubagentActivity } from "./McpToolAccess.testkit.ts";
import { PreviewAutomationBroker } from "./PreviewAutomationBroker.ts";

function makeToolCallState(
  title: string,
  extra?: {
    readonly rawInput?: unknown;
    readonly meta?: unknown;
  },
): AcpToolCallState {
  return {
    toolCallId: "call-1",
    kind: "other",
    status: "inProgress",
    title,
    data: {
      title,
      ...(extra?.rawInput === undefined ? {} : { rawInput: extra.rawInput }),
      ...(extra?.meta === undefined ? {} : { meta: extra.meta }),
    },
  };
}

const LEGACY_IDENTITY_PATTERN =
  /t3[-_ ]?code|mcp__t3|mcp_t3|["'`]t3_|T3_ACP_MCP|T3CODE_|t3-thread:\/\//i;

const EXCLUDED_DIRS = new Set([
  "node_modules",
  "dist",
  "testkit",
  "testUtils",
  "testFixtures",
  "oxlint-plugin-hobotnica",
]);

/**
 * Tight per-file allowlist strictly for Stage 0.1 coexistence guards (refusing stock ~/.t3 /
 * scrubbing ambient T3CODE_*).
 */
const ALLOWED_PRODUCTION_MATCHES: Readonly<Record<string, RegExp>> = {
  "packages/shared/src/testing/providerEnv.ts":
    /^\s*"(?:T3CODE_|T3CODE_HOME|T3_BOOT_SERVICE_UNIT|T3_SERVICE_LAUNCHER_CONTEXT)",\s*$/,
  "apps/server/src/project/WorktreeSetupRunner.ts":
    /\/\^\(\?:T3CODE\|HOBOTNICA\)_\/iu\.test\(key\)/,
};

function collectProductionSourceFiles(repoRoot: string): ReadonlyArray<string> {
  const results: Array<string> = [];
  for (const parent of ["apps", "packages"]) {
    const parentDir = NodePath.join(repoRoot, parent);
    if (!NodeFS.existsSync(parentDir)) continue;
    for (const entry of NodeFS.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name)) continue;
      const srcDir = NodePath.join(parentDir, entry.name, "src");
      if (!NodeFS.existsSync(srcDir)) continue;
      const walk = (dir: string): void => {
        for (const item of NodeFS.readdirSync(dir, { withFileTypes: true })) {
          if (item.isDirectory()) {
            if (!EXCLUDED_DIRS.has(item.name)) walk(NodePath.join(dir, item.name));
            continue;
          }
          if (!item.name.endsWith(".ts") && !item.name.endsWith(".tsx")) continue;
          if (
            item.name.endsWith(".test.ts") ||
            item.name.endsWith(".test.tsx") ||
            item.name.endsWith(".testkit.ts")
          ) {
            continue;
          }
          results.push(NodePath.join(dir, item.name));
        }
      };
      walk(srcDir);
    }
  }
  return results;
}

const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AssetSigner)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({
    watchCredential: () => undefined,
    toolResultEpoch: () => Effect.succeed(0),
    recordToolResult: () => Effect.void,
  }),
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectionStoreV2)({}),
  Layer.mock(WorktreeSetupRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(SecretRequests)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  configTest("hobotnica-mcp-identity-gate-"),
  Layer.mock(ServerSecretStore)({}),
  layerTestSettings(),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({ linkedThreads: () => Effect.succeed({ threads: [] }) }),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(layerNodePlatform));

const layerLiveMcpTools = Layer.merge(McpHttpServer.layerTools, McpHttpServer.layerToolSearch).pipe(
  Layer.provide(
    Layer.sync(McpToolAccess.Discovery, (): McpToolAccess.Discovery["Service"] => new Map()),
  ),
  Layer.provide(layerTestSubagentActivity),
  Layer.provideMerge(layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

describe("MCP identity gate", () => {
  it.effect(
    "registers every SERVER_MCP_TOOLKITS tool on the live McpHttpServer layer without drift",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const servedNames = mcp.tools.map(({ tool }) => tool.name);
        const served = new Set(servedNames);
        const listed = new Set(
          SERVER_MCP_TOOLKITS.flatMap((toolkit) => Object.keys(toolkit.tools)),
        );
        expect(servedNames.length).toBe(served.size);
        expect([...served].toSorted()).toEqual([...listed].toSorted());
      }).pipe(Effect.provide(layerLiveMcpTools)),
  );
  it("keeps KNOWN_HOBOTNICA_TOOLS strictly equal to the live McpHttpServer toolkit inventory", () => {
    const registered = new Set(
      SERVER_MCP_TOOLKITS.flatMap((toolkit) => Object.keys(toolkit.tools)),
    );
    const missingFromKnown = [...registered].filter((tool) => !KNOWN_HOBOTNICA_TOOLS.has(tool));
    const staleInKnown = [...KNOWN_HOBOTNICA_TOOLS].filter((tool) => !registered.has(tool));
    expect(missingFromKnown).toEqual([]);
    expect(staleInKnown).toEqual([]);
    for (const historical of HISTORICAL_MCP_TOOL_NAMES) {
      expect(registered.has(historical)).toBe(false);
      expect(resolveHobotnicaMcpToolId(historical)).toBe(historical);
      const title = `Run mcp_hobotnica_${historical}?`;
      expect(extractMcpToolCallIdentity(makeToolCallState(title))).toBeUndefined();
      expect(
        antigravityPermissionDisposition(
          { runtimeMode: "auto", cwd: "/workspace" },
          {
            sessionId: "session-1",
            toolCall: { toolCallId: "call-1", title, kind: "execute" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        ),
      ).toBe("ask");
    }
  });

  it("resolves prefixed and unprefixed MCP tools cleanly across GLM, Antigravity, Claude, and Codex", () => {
    // 1. GLM bare calls MUST resolve whole tool name BEFORE prefix stripping (Seat 2 B1).
    for (const bareTitle of [
      "hobotnica_thread_read",
      'hobotnica_thread_read: {"threadId":"t1"}',
      "hobotnica_worktree_handoff",
      "hobotnica_worktree_cleanup",
      "delegate_task",
      "preview_snapshot",
      "html_render",
      "request_secret",
    ]) {
      const expectedTool = bareTitle.split(":", 1)[0]!;
      expect(extractMcpToolCallIdentity(makeToolCallState(bareTitle))).toEqual({
        server: MCP_SERVER_ID,
        tool: expectedTool,
      });
      expect(resolveHobotnicaMcpToolId(expectedTool)).toBe(expectedTool);
    }

    // 2. Antigravity direct (`Run mcp_hobotnica_<tool>?`) & proxied (`MCP Tool <tool>`) calls
    for (const tool of [
      "hobotnica_thread_read",
      "delegate_task",
      "preview_snapshot",
      "html_render",
      "request_secret",
    ]) {
      const directTitle = `Run mcp_hobotnica_${tool}?`;
      expect(extractMcpToolCallIdentity(makeToolCallState(directTitle))).toEqual({
        server: MCP_SERVER_ID,
        tool,
      });
      expect(resolveHobotnicaMcpToolId(`mcp_hobotnica_${tool}`)).toBe(tool);

      const permissionRequest = {
        sessionId: "session-1",
        toolCall: { toolCallId: "call-1", title: directTitle, kind: "execute" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      } satisfies EffectAcpSchema.RequestPermissionRequest;
      expect(
        antigravityPermissionDisposition(
          { runtimeMode: "auto", cwd: "/workspace" },
          permissionRequest,
        ),
      ).toBe("allow");

      const proxiedRequest = {
        sessionId: "session-1",
        toolCall: {
          toolCallId: "call-2",
          title: `MCP Tool ${tool}`,
          kind: "execute",
          rawInput: { ServerName: MCP_SERVER_ID, ToolName: tool, Arguments: {} },
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      } satisfies EffectAcpSchema.RequestPermissionRequest;
      expect(
        antigravityPermissionDisposition(
          { runtimeMode: "auto", cwd: "/workspace" },
          proxiedRequest,
        ),
      ).toBe("allow");
      expect(
        extractMcpToolCallIdentity(
          makeToolCallState(`MCP Tool ${tool}`, {
            rawInput: { ServerName: MCP_SERVER_ID, ToolName: tool, Arguments: { ok: true } },
          }),
        ),
      ).toEqual({ server: MCP_SERVER_ID, tool, input: { ok: true } });
    }

    // 3. Claude `mcp__hobotnica__*` format & read-only allowlist
    expect(CLAUDE_HOBOTNICA_MCP_TOOL_WILDCARD).toBe("mcp__hobotnica__*");
    for (const tool of [
      "hobotnica_thread_read",
      "delegate_task",
      "preview_snapshot",
      "html_render",
      "request_secret",
    ]) {
      const claudeName = `mcp__hobotnica__${tool}`;
      expect(resolveHobotnicaMcpToolId(claudeName)).toBe(tool);
      expect(extractMcpToolCallIdentity(makeToolCallState(claudeName))).toEqual({
        server: MCP_SERVER_ID,
        tool,
      });
    }
    for (const allowed of CLAUDE_READ_ONLY_HOBOTNICA_MCP_ALLOWED_TOOLS) {
      expect(allowed.startsWith("mcp__hobotnica__"), allowed).toBe(true);
      const resolved = resolveHobotnicaMcpToolId(allowed);
      expect(resolved !== null && KNOWN_HOBOTNICA_TOOLS.has(resolved), allowed).toBe(true);
    }

    // A call through `tool_call` counts as one to the tool it runs.
    for (const [title, rawInput] of [
      ["tool_call", { name: "request_secret", arguments: { label: "Token" } }],
      [
        "hobotnica__tool_call",
        {
          tool_name: "hobotnica__tool_call",
          tool_input: { name: "request_secret", arguments: { label: "Token" } },
        },
      ],
    ] as const) {
      expect(extractMcpToolCallIdentity(makeToolCallState(title, { rawInput }))).toEqual({
        server: MCP_SERVER_ID,
        tool: "request_secret",
        input: { label: "Token" },
      });
    }

    // 4. Codex `hobotnica-direct` and `hobotnica` formats
    for (const [wireName, expectedTool] of [
      ["hobotnica-direct.hobotnica_thread_wait", "hobotnica_thread_wait"],
      ["hobotnica-direct.delegate_task", "delegate_task"],
      ["hobotnica.hobotnica_thread_read", "hobotnica_thread_read"],
      ["hobotnica.preview_snapshot", "preview_snapshot"],
      ["hobotnica.html_render", "html_render"],
      ["hobotnica.request_secret", "request_secret"],
    ] as const) {
      expect(resolveHobotnicaMcpToolId(wireName)).toBe(expectedTool);
      expect(extractMcpToolCallIdentity(makeToolCallState(wireName))).toEqual({
        server: MCP_SERVER_ID,
        tool: expectedTool,
      });
    }
  });

  it("zero-match production grep CI gate: zero legacy T3 identity references in production source", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
    const files = collectProductionSourceFiles(repoRoot);
    expect(files.length).toBeGreaterThan(200);

    const violations: Array<string> = [];
    for (const absolutePath of files) {
      const relativePath = NodePath.relative(repoRoot, absolutePath).replaceAll("\\", "/");
      const allowedLinePattern = ALLOWED_PRODUCTION_MATCHES[relativePath];
      const lines = NodeFS.readFileSync(absolutePath, "utf8").split(/\r?\n/u);
      lines.forEach((line, index) => {
        if (!LEGACY_IDENTITY_PATTERN.test(line)) return;
        if (allowedLinePattern?.test(line)) return;
        violations.push(`${relativePath}:${index + 1}: ${line.trim()}`);
      });
    }

    expect(violations).toEqual([]);
  });
});
