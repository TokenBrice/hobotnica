// Agent shells carry real provider credentials (CLIProxy sets ANTHROPIC_AUTH_TOKEN and
// ANTHROPIC_BASE_URL) and the host's own Hobotnica or stock T3 state. Tests that read the ambient
// environment then pass or fail by who runs them. Tests that need one of these variables set it
// themselves. Set HOBOTNICA_TEST_KEEP_PROVIDER_ENV=1 to keep them, for example for a live run.
const PROVIDER_ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "CODEX_",
  "DEEPSEEK_",
  "DSH_",
  "GEMINI_",
  "GROK_",
  "OPENAI_",
  "XAI_",
  "HOBOTNICA_",
  "T3CODE_",
];

const PROVIDER_ENV = [
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
];

const KEPT_ENV = new Set([
  // Opt-in: print the transfer budget report, and the replay harness error logs.
  "HOBOTNICA_TRANSFER_BUDGET_REPORT",
  "HOBOTNICA_TEST_VERBOSE_LOGS",
  // CI sets these so the transfer budget integration test writes its report for the job summary.
  "HOBOTNICA_TRANSFER_BUDGET_REPORT_PATH",
  "HOBOTNICA_TRANSFER_BUDGET_RESULT_PATH",
  "HOBOTNICA_TRANSFER_BUDGET_SCENARIOS_PATH",
  // Opt-in: the browser the real-Chromium tests launch instead of a system or bundled one.
  "HOBOTNICA_TEST_HEADLESS_SHELL",
  "HOBOTNICA_BROWSER_EXECUTABLE",
]);

// Agents inside a managed T3/Hobotnica service inherit its home and launcher context, and a live
// run must not point tests at that service either; CI has neither.
const SERVICE_ENV = new Set([
  "T3CODE_HOME",
  "HOBOTNICA_HOME",
  "HOBOTNICA_PORT",
  "HOBOTNICA_HOST",
  "T3_BOOT_SERVICE_UNIT",
  "T3_SERVICE_LAUNCHER_CONTEXT",
]);

// Windows environment names are case-insensitive, so Anthropic_Api_Key is still a credential.
// oxlint-disable-next-line hobotnica/no-global-process-runtime -- Setup file for every package, the zero-Effect cockpit included, so it cannot import HostProcess.
const envName = (key: string) => (process.platform === "win32" ? key.toUpperCase() : key);

for (const key of Object.keys(process.env)) {
  if (SERVICE_ENV.has(envName(key))) delete process.env[key];
}

if (process.env.HOBOTNICA_TEST_KEEP_PROVIDER_ENV !== "1") {
  for (const key of Object.keys(process.env)) {
    const name = envName(key);
    if (KEPT_ENV.has(name)) continue;
    if (
      PROVIDER_ENV.includes(name) ||
      PROVIDER_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      delete process.env[key];
    }
  }
}
