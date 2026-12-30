import { ORCHESTRATION_PROTOCOL_HEADER } from "@hobotnica/contracts";

export const browserApiCorsAllowedMethods = ["GET", "POST", "DELETE", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "dpop",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;

export const MCP_HTTP_PATH = "/mcp";
