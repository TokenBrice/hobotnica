import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

const SERVICE_ENV = [
  "T3CODE_HOME",
  "HOBOTNICA_HOME",
  "HOBOTNICA_PORT",
  "HOBOTNICA_HOST",
  "T3_BOOT_SERVICE_UNIT",
  "T3_SERVICE_LAUNCHER_CONTEXT",
];

const loadWith = async (env: Record<string, string>) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.resetModules();
  await import("./providerEnv.ts");
};

const pretendWindows = () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", platform);
  });
};

describe("provider test env", () => {
  it("scrubs provider credentials and keeps the configured test browser", async () => {
    await loadWith({
      HOBOTNICA_TEST_KEEP_PROVIDER_ENV: "0",
      DEEPSEEK_API_KEY: "deepseek",
      DSH_TOKEN: "dsh",
      GEMINI_API_KEY: "gemini",
      GOOGLE_API_KEY: "google",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      ANTHROPIC_AUTH_TOKEN: "anthropic",
      HOBOTNICA_BROWSER_EXECUTABLE: "/opt/chromium",
      HOBOTNICA_TEST_HEADLESS_SHELL: "/opt/headless-shell",
      GOOGLE_CLOUD_PROJECT: "unrelated",
    });

    for (const key of [
      "DEEPSEEK_API_KEY",
      "DSH_TOKEN",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "ANTHROPIC_AUTH_TOKEN",
    ]) {
      expect(process.env).not.toHaveProperty(key);
    }
    expect(process.env.HOBOTNICA_BROWSER_EXECUTABLE).toBe("/opt/chromium");
    expect(process.env.HOBOTNICA_TEST_HEADLESS_SHELL).toBe("/opt/headless-shell");
    expect(process.env.GOOGLE_CLOUD_PROJECT).toBe("unrelated");
  });

  it("keeps the opt-in test log switches and scrubs other Hobotnica variables", async () => {
    await loadWith({
      HOBOTNICA_TEST_KEEP_PROVIDER_ENV: "0",
      HOBOTNICA_TEST_VERBOSE_LOGS: "1",
      HOBOTNICA_TRANSFER_BUDGET_REPORT: "1",
      HOBOTNICA_TEST_UNLISTED: "1",
    });

    expect(process.env.HOBOTNICA_TEST_VERBOSE_LOGS).toBe("1");
    expect(process.env.HOBOTNICA_TRANSFER_BUDGET_REPORT).toBe("1");
    expect(process.env).not.toHaveProperty("HOBOTNICA_TEST_UNLISTED");
  });

  it("matches provider names case-insensitively on Windows", async () => {
    pretendWindows();
    await loadWith({
      HOBOTNICA_TEST_KEEP_PROVIDER_ENV: "0",
      Anthropic_Auth_Token: "anthropic",
      Google_Api_Key: "google",
      Hobotnica_Browser_Executable: "/opt/chromium",
    });

    expect(process.env).not.toHaveProperty("Anthropic_Auth_Token");
    expect(process.env).not.toHaveProperty("Google_Api_Key");
    expect(process.env.Hobotnica_Browser_Executable).toBe("/opt/chromium");
  });

  it("isolates tests from a managed service even when provider env is kept", async () => {
    await loadWith({
      HOBOTNICA_TEST_KEEP_PROVIDER_ENV: "1",
      ANTHROPIC_AUTH_TOKEN: "anthropic",
      ...Object.fromEntries(SERVICE_ENV.map((key) => [key, "inherited"])),
    });

    for (const key of SERVICE_ENV) expect(process.env).not.toHaveProperty(key);
    expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe("anthropic");
  });

  it("matches managed service names case-insensitively on Windows", async () => {
    pretendWindows();
    await loadWith({
      HOBOTNICA_TEST_KEEP_PROVIDER_ENV: "1",
      Hobotnica_Home: "inherited",
      T3_Boot_Service_Unit: "inherited",
      Anthropic_Auth_Token: "anthropic",
    });

    expect(process.env).not.toHaveProperty("Hobotnica_Home");
    expect(process.env).not.toHaveProperty("T3_Boot_Service_Unit");
    expect(process.env.Anthropic_Auth_Token).toBe("anthropic");
  });
});
