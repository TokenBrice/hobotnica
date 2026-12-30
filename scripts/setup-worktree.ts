// @effect-diagnostics nodeBuiltinImport:off -- Runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ENV_FILES = [".env", ".env.local"];

export function hasVpInDirectory(
  directory: string,
  // oxlint-disable-next-line hobotnica/no-global-process-runtime -- Runs before workspace dependencies exist.
  platform: NodeJS.Platform = process.platform,
): boolean {
  const candidates = platform === "win32" ? ["vp.cmd", "vp.exe", "vp"] : ["vp"];
  for (const name of candidates) {
    try {
      const file = NodePath.join(directory, name);
      if (!NodeFS.statSync(file).isFile()) continue;
      if (platform !== "win32") NodeFS.accessSync(file, NodeFS.constants.X_OK);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function runSetupWorktree(): Promise<void> {
  const worktree = NodePath.dirname(import.meta.dirname);

  // Hobotnica runs setup in the background, so agents can start before it ends.
  // `setup-running` holds this PID until setup ends with `setup-done` or
  // `setup-failed`, so agents wait instead of racing it with their own `vp i`.
  const markerDir = NodePath.join(worktree, ".hobotnica");
  const runningMarker = NodePath.join(markerDir, "setup-running");
  const doneMarker = NodePath.join(markerDir, "setup-done");
  const failedMarker = NodePath.join(markerDir, "setup-failed");
  NodeFS.mkdirSync(markerDir, { recursive: true });

  let ownsRunningLock = false;
  const claimRunningMarker = () => {
    NodeFS.writeFileSync(runningMarker, `${process.pid}\n`, { flag: "wx" });
    ownsRunningLock = true;
  };
  try {
    claimRunningMarker();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let existingPid = Number.NaN;
    try {
      existingPid = Number.parseInt(NodeFS.readFileSync(runningMarker, "utf8").trim(), 10);
    } catch {
      existingPid = Number.NaN;
    }
    if (isPidAlive(existingPid)) {
      process.stderr.write(
        `Worktree setup is already running (pid ${existingPid} holds ${runningMarker}).\n`,
      );
      process.exit(1);
    }
    NodeFS.rmSync(runningMarker, { force: true });
    claimRunningMarker();
  }

  NodeFS.rmSync(doneMarker, { force: true });
  NodeFS.rmSync(failedMarker, { force: true });

  let failureDetail = "";
  process.on("uncaughtExceptionMonitor", (error) => {
    failureDetail = error.stack ?? String(error);
  });
  process.on("exit", (code) => {
    if (!ownsRunningLock) return;
    if (code === 0) {
      NodeFS.rmSync(failedMarker, { force: true });
      NodeFS.writeFileSync(doneMarker, "");
    } else {
      NodeFS.rmSync(doneMarker, { force: true });
      NodeFS.writeFileSync(failedMarker, `Setup exited with code ${code}.\n${failureDetail}\n`);
    }
    NodeFS.rmSync(runningMarker, { force: true });
  });
  // A cancelled setup must still leave a marker, or agents would wait forever.
  // During install, the signal goes on to the installer and setup exits when the
  // install output closes. Any child the shell leaves behind holds that output
  // open, so no marker appears while `vp i` can still write node_modules.
  let cancelSignal: NodeJS.Signals | undefined;
  let activeInstall: NodeChildProcess.ChildProcess | undefined;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      cancelSignal = signal;
      if (activeInstall) activeInstall.kill(signal);
      else process.exit(1);
    });
  }

  const projectRoot = process.env.HOBOTNICA_PROJECT_ROOT;
  if (!projectRoot) {
    throw new Error(
      "HOBOTNICA_PROJECT_ROOT is not set. Run this through the hobotnica.json setup action.",
    );
  }

  // Some hosts have `vp` only in a checkout's node_modules/.bin. This worktree may have none yet, so
  // fall back to the project root's copy, after everything already on PATH.
  function pathWithVp(): string {
    const entries = (process.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean);
    if (!entries.some((dir) => hasVpInDirectory(dir))) {
      const fallback = [worktree, projectRoot!]
        .map((checkout) => NodePath.join(checkout, "node_modules", ".bin"))
        .find((dir) => hasVpInDirectory(dir));
      if (fallback) entries.push(fallback);
    }
    return entries.join(NodePath.delimiter);
  }

  function readStoreDir(checkout: string): unknown {
    return JSON.parse(
      NodeFS.readFileSync(NodePath.join(checkout, "node_modules", ".modules.yaml"), "utf8"),
    ).storeDir;
  }

  function canInstallOffline(parent: string): boolean {
    try {
      const device = NodeFS.statSync(worktree).dev;
      if (NodeFS.statSync(parent).dev !== device) return false;
      const storeDir = readStoreDir(parent);
      if (typeof storeDir !== "string" || NodeFS.statSync(storeDir).dev !== device) return false;

      const storeFiles = NodePath.join(storeDir, "files");
      const hasCachedFiles = NodeFS.readdirSync(storeFiles, { withFileTypes: true }).some(
        (prefix) =>
          prefix.isDirectory() &&
          NodeFS.readdirSync(NodePath.join(storeFiles, prefix.name)).length > 0,
      );
      if (!hasCachedFiles) return false;

      const lockfileHash = (checkout: string) =>
        NodeCrypto.hash("sha256", NodeFS.readFileSync(NodePath.join(checkout, "pnpm-lock.yaml")));
      return lockfileHash(parent) === lockfileHash(worktree);
    } catch {
      return false;
    }
  }

  async function runInstall(command: string) {
    // Windows needs the shell for vp shims. On POSIX, exec lets vp receive cancellation directly.
    // oxlint-disable-next-line hobotnica/no-global-process-runtime -- Runs before workspace dependencies exist.
    const invocation = process.platform === "win32" ? command : `exec ${command}`;
    const install = NodeChildProcess.spawn(invocation, {
      cwd: worktree,
      env: { ...process.env, PATH: pathWithVp() },
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeInstall = install;
    let installOutput = "";
    for (const [source, target] of [
      [install.stdout, process.stdout],
      [install.stderr, process.stderr],
    ] as const) {
      source.setEncoding("utf8");
      source.on("data", (chunk: string) => {
        target.write(chunk);
        installOutput = (installOutput + chunk).slice(-8_000);
      });
    }
    const { status, signal } = await new Promise<{
      status: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      install.on("error", (error) => {
        installOutput += error.message;
      });
      install.once("close", (status, signal) => resolve({ status, signal }));
    });
    activeInstall = undefined;
    if (cancelSignal || signal) {
      failureDetail = `Cancelled by ${cancelSignal ?? signal}.`;
      process.exit(status || 1);
    }
    if (status !== 0) failureDetail = installOutput.trimEnd().split("\n").slice(-30).join("\n");
    return status;
  }

  // pnpm needs --yes because stdin is closed during worktree setup.
  let installStatus: number | null = null;
  if (canInstallOffline(projectRoot)) {
    installStatus = await runInstall("vp i --frozen-lockfile --offline --prefer-offline -- --yes");
    if (installStatus !== 0)
      process.stderr.write("Offline install failed. Retrying standard install.\n");
  }
  if (installStatus !== 0) installStatus = await runInstall("vp i --frozen-lockfile -- --yes");
  if (installStatus !== 0) process.exit(installStatus || 1);

  function isExecutableFile(file: string): boolean {
    try {
      if (!NodeFS.statSync(file).isFile()) return false;
      // oxlint-disable-next-line hobotnica/no-global-process-runtime -- Runs before workspace dependencies exist.
      if (process.platform !== "win32") NodeFS.accessSync(file, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  // Linked worktrees inherit core.hooksPath = .vite-hooks/_, whose shims are gitignored.
  // If `vp i` did not materialize an executable shim (for example when prepare was skipped),
  // run `vp config` and verify the postcondition unless hooks were explicitly disabled.
  const trackedPrePush = NodePath.join(worktree, ".vite-hooks", "pre-push");
  const prePushShim = NodePath.join(worktree, ".vite-hooks", "_", "pre-push");
  if (NodeFS.existsSync(trackedPrePush) && !isExecutableFile(prePushShim)) {
    if (process.env.VP_GIT_HOOKS === "0") {
      process.stderr.write("Skipping git hook setup because VP_GIT_HOOKS=0.\n");
    } else {
      const hookStatus = await runInstall("vp config --no-agent");
      if (hookStatus !== 0) process.exit(hookStatus || 1);
      if (!isExecutableFile(prePushShim)) {
        throw new Error(
          `Git pre-push hook shim ${prePushShim} is missing or not executable after \`vp config --no-agent\`. Run \`vp config --no-agent\` in this worktree or set VP_GIT_HOOKS=0 to skip hook setup.`,
        );
      }
    }
  }

  // pnpm cannot clone or hardlink across filesystems, so a store on another
  // device silently turns every worktree install into a full copy.
  try {
    const storeDir = readStoreDir(worktree);
    if (
      typeof storeDir === "string" &&
      NodeFS.statSync(storeDir).dev !== NodeFS.statSync(NodePath.join(worktree, "node_modules")).dev
    ) {
      process.stderr.write(
        [
          "",
          "WARNING: the pnpm store is on a different filesystem than this worktree.",
          `  store:    ${storeDir}`,
          `  worktree: ${worktree}`,
          "pnpm cannot hardlink or clone across filesystems, so it copied every package into node_modules.",
          "Fix: put the store on the worktree's filesystem, for example:",
          `  pnpm config set store-dir ${JSON.stringify(NodePath.join(NodePath.dirname(worktree), ".pnpm-store"))} --global`,
          "",
          "",
        ].join("\n"),
      );
    }
  } catch (error) {
    process.stderr.write(`Skipping cross-device pnpm store check: ${String(error)}\n`);
  }

  // Worktrees link main-checkout env files; replace only symlinks so real files always survive.
  for (const file of ENV_FILES) {
    const source = NodePath.join(projectRoot, file);
    const sourceStat = NodeFS.lstatSync(source, { throwIfNoEntry: false });
    if (!sourceStat) continue;
    if (!sourceStat.isFile()) {
      process.stderr.write(`Skipping ${file}: ${source} is not a regular file.\n`);
      continue;
    }
    const target = NodePath.join(worktree, file);
    const existing = NodeFS.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isSymbolicLink()) continue;
    if (existing) NodeFS.rmSync(target);
    NodeFS.symlinkSync(source, target);
  }

  // `.repos` is ignored reference material, so share the project root's copy instead of a per-worktree
  // clone. `sync:repos` refuses to write through this link. Keep any `.repos` entry the worktree has.
  // The install already succeeded, so an unreadable source or a concurrent `sync:repos` only skips the link.
  const reposSource = NodePath.join(projectRoot, ".repos");
  const reposTarget = NodePath.join(worktree, ".repos");
  try {
    if (
      NodeFS.statSync(reposSource, { throwIfNoEntry: false })?.isDirectory() &&
      !NodeFS.lstatSync(reposTarget, { throwIfNoEntry: false })
    ) {
      // oxlint-disable-next-line hobotnica/no-global-process-runtime -- Runs before workspace dependencies exist.
      const reposLinkType = process.platform === "win32" ? "junction" : "dir";
      NodeFS.symlinkSync(reposSource, reposTarget, reposLinkType);
    }
  } catch (error) {
    process.stderr.write(`Skipping the shared .repos link: ${String(error)}\n`);
  }
}

if (import.meta.main) {
  await runSetupWorktree();
}
