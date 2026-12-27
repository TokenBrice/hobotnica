import { type ThreadId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { MCP_TOOL_EXPOSURE_HEADER, type McpToolExposureMode } from "@hobotnica/shared/mcpApp";
import { type SelfInvocation, selfInvocationArgs } from "@hobotnica/shared/nodeRuntime";
import {
  ACP_MCP_AUTHORIZATION_ENV,
  ACP_MCP_CALL_ENV,
  ACP_MCP_ENDPOINT_ENV,
  ACP_MCP_TOOL_EXPOSURE_ENV,
  ACP_MCP_ENTRYPOINT_ENV,
  ACP_MCP_NODE_ENV,
  MCP_SERVER_ID,
  THREAD_ID_ENV,
} from "@hobotnica/shared/mcpIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as McpProviderSession from "@hobotnica/provider-core/server/mcpSession";

export interface AcpMcpContext {
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly native?: {
    readonly serverId: string;
    readonly threadId: ThreadId;
    readonly credentialId: string;
    readonly toolExposure?: McpToolExposureMode;
  };
}

// A GUI-subsystem executable (packaged Windows desktop) does not hold the console, so PowerShell
// neither waits for it nor captures its output or exit code; cmd.exe running a batch file does.
// cmd.exe decodes batch files with the console code page, so paths come from the (UTF-16) environment.
const ACP_MCP_CALL_LAUNCHER = [
  "@echo off",
  "setlocal EnableExtensions DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  `if not defined ${ACP_MCP_ENTRYPOINT_ENV} goto packaged`,
  `"%${ACP_MCP_NODE_ENV}%" "%${ACP_MCP_ENTRYPOINT_ENV}%" acp-mcp-call %*`,
  "exit /b %errorlevel%",
  ":packaged",
  `"%${ACP_MCP_NODE_ENV}%" acp-mcp-call %*`,
  "",
].join("\r\n");

export const writeAcpMcpCallLauncher = Effect.fn("AcpAdapterV2.writeAcpMcpCallLauncher")(function* (
  stateDir: string,
) {
  if (!(yield* HostProcess.isWindows)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = `${stateDir}\\acp`;
  const launcherPath = `${dir}\\acp-mcp-call.cmd`;
  return yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFileString(launcherPath, ACP_MCP_CALL_LAUNCHER)),
    Effect.as(launcherPath),
    Effect.catch((error) =>
      Effect.logWarning("Could not write the ACP terminal tool launcher.", error).pipe(
        Effect.as(undefined),
      ),
    ),
  );
});

export function acpMcpContext(
  session: McpProviderSession.McpProviderSessionConfig | undefined,
  self: SelfInvocation,
  mcpOverHttp: boolean | undefined,
  callLauncher: string | undefined,
  toolExposure?: McpToolExposureMode,
): AcpMcpContext {
  if (session === undefined) {
    return { servers: [], acpServers: [], httpServers: [] };
  }
  const serverId = `${MCP_SERVER_ID}:${session.providerSessionId}`;
  // codex-acp 1.2.0 and pi-acp drop injected HTTP servers, so HTTP is opt-in per flavor.
  return {
    servers: [
      {
        name: MCP_SERVER_ID,
        command: self.command,
        args: [...selfInvocationArgs(self, ["acp-mcp-bridge"])],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: ACP_MCP_ENDPOINT_ENV, value: session.endpoint },
          { name: ACP_MCP_AUTHORIZATION_ENV, value: session.authorizationHeader },
          { name: ACP_MCP_TOOL_EXPOSURE_ENV, value: toolExposure ?? "eager" },
        ],
      },
    ],
    acpServers: [{ type: "acp", name: MCP_SERVER_ID, serverId }],
    httpServers:
      mcpOverHttp === true
        ? [
            {
              type: "http",
              name: MCP_SERVER_ID,
              url: session.endpoint,
              headers: [
                { name: "Authorization", value: session.authorizationHeader },
                ...(toolExposure === undefined
                  ? []
                  : [{ name: MCP_TOOL_EXPOSURE_HEADER, value: toolExposure }]),
              ],
            },
          ]
        : [],
    native: {
      serverId,
      threadId: session.threadId,
      credentialId: session.providerSessionId,
      ...(toolExposure === undefined ? {} : { toolExposure }),
    },
    processEnvironment: {
      [THREAD_ID_ENV]: session.threadId,
      [ACP_MCP_ENDPOINT_ENV]: session.endpoint,
      [ACP_MCP_AUTHORIZATION_ENV]: session.authorizationHeader,
      [ACP_MCP_NODE_ENV]: self.command,
      ...(self.entrypoint === undefined ? {} : { [ACP_MCP_ENTRYPOINT_ENV]: self.entrypoint }),
      ...(callLauncher === undefined ? {} : { [ACP_MCP_CALL_ENV]: callLauncher }),
    },
  };
}
