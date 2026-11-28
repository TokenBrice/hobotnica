// Agents inside a managed T3/Hobotnica service inherit its home and launcher context; CI has neither.
for (const name of [
  "T3CODE_HOME",
  "HOBOTNICA_HOME",
  "HOBOTNICA_PORT",
  "HOBOTNICA_HOST",
  "T3_BOOT_SERVICE_UNIT",
  "T3_SERVICE_LAUNCHER_CONTEXT",
]) {
  delete process.env[name];
}
