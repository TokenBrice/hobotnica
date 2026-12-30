import { describe, expect, it } from "vite-plus/test";

import {
  GLM_API_KEY_NAMES,
  GLM_REGISTRY_AGENT_ID,
  isGlmAcpConfig,
  isGlmExecutableName,
} from "./glmConfig.ts";
import { GLM_REGISTRY_AGENT_ID as WIRE_GLM_REGISTRY_AGENT_ID } from "./wireConstants.ts";

describe("glmConfig", () => {
  it("exports canonical GLM agent id and API key names", () => {
    expect(GLM_REGISTRY_AGENT_ID).toBe(WIRE_GLM_REGISTRY_AGENT_ID);
    expect(GLM_REGISTRY_AGENT_ID).toBe("glm-acp-agent");
    expect(GLM_API_KEY_NAMES).toEqual(["Z_AI_API_KEY", "ZAI_API_KEY"]);
  });

  it("matches GLM executable names across platforms and rejects others", () => {
    for (const candidate of [
      "glm",
      "glm-acp-agent",
      "/usr/local/bin/glm-acp-agent",
      "C:\\tools\\glm.exe",
      "C:\\tools\\glm-acp-agent.cmd",
      "  /opt/bin/GLM  ",
    ]) {
      expect(isGlmExecutableName(candidate), candidate).toBe(true);
    }
    for (const candidate of ["", "   ", "opencode", "/usr/bin/glm-other", "my-glm"]) {
      expect(isGlmExecutableName(candidate), candidate).toBe(false);
    }
  });

  it("classifies GLM ACP configs with commandPath taking precedence over registry agentId", () => {
    expect(isGlmAcpConfig({ source: "local", commandPath: "/usr/bin/glm-acp-agent" })).toBe(true);
    expect(isGlmAcpConfig({ source: "registry", agentId: "glm-acp-agent" })).toBe(true);
    expect(
      isGlmAcpConfig({
        source: "registry",
        agentId: "glm-acp-agent",
        commandPath: "/usr/bin/opencode",
      }),
    ).toBe(false);
    expect(
      isGlmAcpConfig({
        source: "registry",
        agentId: "opencode",
        commandPath: "/usr/bin/glm",
      }),
    ).toBe(true);
    expect(isGlmAcpConfig({ source: "local", agentId: "glm-acp-agent", commandPath: "" })).toBe(
      false,
    );
    expect(isGlmAcpConfig(null)).toBe(false);
    expect(isGlmAcpConfig([])).toBe(false);
  });
});
