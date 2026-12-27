import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
import { ACP_MCP_TOOL_EXPOSURE_ENV } from "@hobotnica/shared/mcpIdentity";

import { acpMcpContext } from "./acpMcpLauncher.ts";

const session: Parameters<typeof acpMcpContext>[0] = {
  threadId: ThreadId.make("thread"),
  providerSessionId: "credential",
  environmentId: EnvironmentId.make("test"),
  providerInstanceId: ProviderInstanceId.make("acp"),
  endpoint: "http://127.0.0.1:1/mcp",
  authorizationHeader: "Bearer launcher-test",
  browserToolsAvailable: false,
};
const self = { command: "/usr/bin/node", entrypoint: "/opt/hobotnica/bin.mjs" };

describe("acpMcpContext", () => {
  it.each([undefined, "deferred-proxy"] as const)(
    "carries %s exposure over every transport",
    (toolExposure) => {
      const context = acpMcpContext(session, self, true, undefined, toolExposure);
      const [stdio] = context.servers;
      expect(
        stdio !== undefined && "env" in stdio && Array.isArray(stdio.env)
          ? stdio.env.find((entry) => entry.name === ACP_MCP_TOOL_EXPOSURE_ENV)?.value
          : undefined,
      ).toBe(toolExposure ?? "eager");
      const [http] = context.httpServers;
      expect(
        http !== undefined && "headers" in http && Array.isArray(http.headers)
          ? http.headers.find((entry) => entry.name === MCP_TOOL_EXPOSURE_HEADER)?.value
          : undefined,
      ).toBe(toolExposure);
      expect(context.native?.toolExposure).toBe(toolExposure);
    },
  );
});
