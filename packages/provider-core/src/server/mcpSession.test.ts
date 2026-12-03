import { expect, it } from "vite-plus/test";
import { MCP_TOOL_EXPOSURE_HEADER } from "./mcpSession.ts";

it("uses the Hobotnica tool exposure header for provider requests", () => {
  expect(MCP_TOOL_EXPOSURE_HEADER).toBe("hobotnica-tool-exposure");
});
