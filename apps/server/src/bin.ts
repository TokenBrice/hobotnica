import { isEntrypoint } from "./entrypoint.ts";

function ignoreOutputError(): void {}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  // Logs go to stdout and stderr, which may be a closed desktop launcher pipe or a log file on
  // a full disk. Node emits a failed write as an unhandled stream error that crashes the process
  // and skips shutdown, so drop the line instead.
  process.stdout.on("error", ignoreOutputError);
  process.stderr.on("error", ignoreOutputError);

  if (process.argv[2] === "__process-launcher") {
    // Single executables host the launcher here; other builds start process-launcher.mjs directly.
    const { runProcessLauncher } = await import("./process/processLauncherWorker.ts");
    runProcessLauncher();
  } else {
    const { runCliCommand } = await import("./binMain.ts");
    await runCliCommand();
  }
}
