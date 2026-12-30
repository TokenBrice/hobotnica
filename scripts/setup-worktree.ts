// @effect-diagnostics nodeBuiltinImport:off -- Runs before `vp i`, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ENV_FILES = [".env", ".env.local"];
const DEFAULT_INCOMPLETE_MARKER_GRACE_MS = 5_000;
const DEFAULT_RETRY_DELAY_MS = 25;
const DEFAULT_MAX_CLAIM_ATTEMPTS = 20;

export interface SetupMarkerFs {
  readonly mkdirSync: (path: string, options?: { readonly recursive?: boolean }) => unknown;
  readonly readFileSync: (path: string, encoding: "utf8") => string;
  readonly writeFileSync: (
    path: string,
    data: string,
    options?: { readonly flag?: string },
  ) => void;
  readonly linkSync: (existingPath: string, newPath: string) => void;
  readonly rmSync: (path: string, options?: { readonly force?: boolean }) => void;
  readonly statSync: (path: string) => { readonly mtimeMs: number };
}

export type ParsedSetupMarker =
  | { readonly kind: "complete"; readonly pid: number; readonly claimId?: string }
  | { readonly kind: "incomplete" };

export interface SetupMarkerClaim {
  readonly markerDir: string;
  readonly runningMarker: string;
  readonly doneMarker: string;
  readonly failedMarker: string;
  readonly pid: number;
  readonly claimId: string;
  readonly content: string;
}

export type AcquireSetupMarkerResult =
  | { readonly acquired: true; readonly claim: SetupMarkerClaim }
  | {
      readonly acquired: false;
      readonly reason: "already-running" | "initializing" | "reclaim-in-progress";
      readonly existingPid?: number;
    };

export interface AcquireSetupMarkerOptions {
  readonly fs?: SetupMarkerFs;
  readonly pid?: number;
  readonly claimId?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
  readonly delay?: (ms: number) => Promise<void>;
  readonly retryDelayMs?: number;
  readonly maxAttempts?: number;
  readonly incompleteGraceMs?: number;
  readonly onBeforeReclaim?: (observedRaw: string) => Promise<void> | void;
  readonly onReclaimLockAcquired?: () => Promise<void> | void;
}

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

export function parseSetupMarker(raw: string): ParsedSetupMarker {
  if (!raw.endsWith("\n")) return { kind: "incomplete" };
  const body = raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.slice(0, -1);
  if (body.length === 0) return { kind: "incomplete" };
  const lines = body.split(/\r?\n/);
  if (lines.length > 2) return { kind: "incomplete" };
  const pidLine = lines[0]?.trim() ?? "";
  if (!/^[1-9]\d*$/.test(pidLine)) return { kind: "incomplete" };
  const pid = Number.parseInt(pidLine, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { kind: "incomplete" };
  if (lines.length === 1) return { kind: "complete", pid };
  const claimId = lines[1]?.trim() ?? "";
  if (claimId.length === 0) return { kind: "incomplete" };
  return { kind: "complete", pid, claimId };
}

function readFileIfExists(
  fs: Pick<SetupMarkerFs, "readFileSync">,
  path: string,
): string | undefined {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function statIfExists(
  fs: Pick<SetupMarkerFs, "statSync">,
  path: string,
): { readonly mtimeMs: number } | undefined {
  try {
    return fs.statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// Publish the full claim atomically via hardlink so readers never observe a zero-byte
// entry between O_CREAT and write(); fall back to O_EXCL write where hardlinks fail.
function createExclusiveFile(
  fs: Pick<SetupMarkerFs, "writeFileSync" | "linkSync" | "rmSync">,
  targetPath: string,
  content: string,
  tempSuffix: string,
): boolean {
  const tempPath = `${targetPath}.${tempSuffix}.tmp`;
  fs.writeFileSync(tempPath, content, { flag: "wx" });
  try {
    fs.linkSync(tempPath, targetPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (
      code !== "EPERM" &&
      code !== "EXDEV" &&
      code !== "ENOSYS" &&
      code !== "ENOTSUP" &&
      code !== "EOPNOTSUPP"
    ) {
      throw error;
    }
    try {
      fs.writeFileSync(targetPath, content, { flag: "wx" });
      return true;
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw fallbackError;
    }
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

type MarkerInspection =
  | { readonly state: "missing" }
  | { readonly state: "live"; readonly pid: number; readonly raw: string }
  | { readonly state: "indeterminate"; readonly raw: string }
  | { readonly state: "stale"; readonly raw: string; readonly pid?: number };

function inspectMarker(
  fs: Pick<SetupMarkerFs, "readFileSync" | "statSync">,
  path: string,
  checkPidAlive: (pid: number) => boolean,
  now: () => number,
  incompleteGraceMs: number,
): MarkerInspection {
  const raw = readFileIfExists(fs, path);
  if (raw === undefined) return { state: "missing" };
  const parsed = parseSetupMarker(raw);
  if (parsed.kind === "complete") {
    return checkPidAlive(parsed.pid)
      ? { state: "live", pid: parsed.pid, raw }
      : { state: "stale", pid: parsed.pid, raw };
  }
  const stat = statIfExists(fs, path);
  if (!stat) return { state: "missing" };
  return now() - stat.mtimeMs >= incompleteGraceMs
    ? { state: "stale", raw }
    : { state: "indeterminate", raw };
}

export function isSetupMarkerOwned(
  claim: SetupMarkerClaim,
  fs: Pick<SetupMarkerFs, "readFileSync"> = NodeFS,
): boolean {
  return readFileIfExists(fs, claim.runningMarker) === claim.content;
}

export function finalizeSetupMarker(
  claim: SetupMarkerClaim,
  outcome: { readonly exitCode: number; readonly failureDetail: string },
  fs: Pick<SetupMarkerFs, "readFileSync" | "writeFileSync" | "rmSync"> = NodeFS,
): boolean {
  if (!isSetupMarkerOwned(claim, fs)) return false;
  if (outcome.exitCode === 0) {
    fs.rmSync(claim.failedMarker, { force: true });
    fs.writeFileSync(claim.doneMarker, "");
  } else {
    fs.rmSync(claim.doneMarker, { force: true });
    fs.writeFileSync(
      claim.failedMarker,
      `Setup exited with code ${outcome.exitCode}.\n${outcome.failureDetail}\n`,
    );
  }
  if (isSetupMarkerOwned(claim, fs)) {
    fs.rmSync(claim.runningMarker, { force: true });
  }
  return true;
}

export async function acquireSetupMarker(
  markerDir: string,
  options: AcquireSetupMarkerOptions = {},
): Promise<AcquireSetupMarkerResult> {
  const fs = options.fs ?? NodeFS;
  const pid = options.pid ?? process.pid;
  const claimId = options.claimId ?? NodeCrypto.randomUUID();
  const checkPidAlive = options.isPidAlive ?? isPidAlive;
  const now = options.now ?? Date.now;
  const delay =
    options.delay ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        // @effect-diagnostics-next-line globalTimers:off -- Runs before `vp i`, so Effect timers do not exist.
        setTimeout(resolve, ms);
      }));
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_CLAIM_ATTEMPTS;
  const incompleteGraceMs = options.incompleteGraceMs ?? DEFAULT_INCOMPLETE_MARKER_GRACE_MS;

  const runningMarker = NodePath.join(markerDir, "setup-running");
  const reclaimLock = NodePath.join(markerDir, "setup-reclaim.lock");
  const doneMarker = NodePath.join(markerDir, "setup-done");
  const failedMarker = NodePath.join(markerDir, "setup-failed");
  const content = `${pid}\n${claimId}\n`;
  const claim: SetupMarkerClaim = {
    markerDir,
    runningMarker,
    doneMarker,
    failedMarker,
    pid,
    claimId,
    content,
  };

  fs.mkdirSync(markerDir, { recursive: true });

  let lastFailure: {
    readonly reason: "already-running" | "initializing" | "reclaim-in-progress";
    readonly existingPid?: number;
  } = { reason: "initializing" };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (createExclusiveFile(fs, runningMarker, content, `${claimId}-run-${attempt}`)) {
      return { acquired: true, claim };
    }

    const observed = inspectMarker(fs, runningMarker, checkPidAlive, now, incompleteGraceMs);
    if (observed.state === "missing") continue;
    if (observed.state === "live") {
      return { acquired: false, reason: "already-running", existingPid: observed.pid };
    }
    if (observed.state === "indeterminate") {
      lastFailure = { reason: "initializing" };
      if (attempt + 1 < maxAttempts) await delay(retryDelayMs);
      continue;
    }

    if (options.onBeforeReclaim) {
      await options.onBeforeReclaim(observed.raw);
    }

    const acquiredReclaimLock = createExclusiveFile(
      fs,
      reclaimLock,
      content,
      `${claimId}-reclaim-${attempt}`,
    );
    if (!acquiredReclaimLock) {
      const lockState = inspectMarker(fs, reclaimLock, checkPidAlive, now, incompleteGraceMs);
      if (lockState.state === "missing") continue;
      if (lockState.state === "stale") {
        if (readFileIfExists(fs, reclaimLock) === lockState.raw) {
          try {
            fs.rmSync(reclaimLock, { force: true });
          } catch {
            // Already removed or replaced.
          }
        }
        continue;
      }
      lastFailure =
        lockState.state === "live"
          ? { reason: "reclaim-in-progress", existingPid: lockState.pid }
          : { reason: "reclaim-in-progress" };
      if (attempt + 1 < maxAttempts) await delay(retryDelayMs);
      continue;
    }

    let shouldDelay = false;
    try {
      if (options.onReclaimLockAcquired) {
        await options.onReclaimLockAcquired();
      }
      const rechecked = inspectMarker(fs, runningMarker, checkPidAlive, now, incompleteGraceMs);
      if (rechecked.state === "live") {
        return { acquired: false, reason: "already-running", existingPid: rechecked.pid };
      }
      if (rechecked.state === "indeterminate") {
        lastFailure = { reason: "initializing" };
        shouldDelay = true;
      } else if (rechecked.state === "missing") {
        if (createExclusiveFile(fs, runningMarker, content, `${claimId}-claim-${attempt}`)) {
          return { acquired: true, claim };
        }
      } else if (rechecked.raw === observed.raw && readFileIfExists(fs, reclaimLock) === content) {
        fs.rmSync(runningMarker, { force: true });
        if (createExclusiveFile(fs, runningMarker, content, `${claimId}-claim-${attempt}`)) {
          return { acquired: true, claim };
        }
      }
    } finally {
      if (readFileIfExists(fs, reclaimLock) === content) {
        try {
          fs.rmSync(reclaimLock, { force: true });
        } catch {
          // Best-effort reclaim lock cleanup.
        }
      }
    }

    if (shouldDelay && attempt + 1 < maxAttempts) {
      await delay(retryDelayMs);
    }
  }

  return { acquired: false, ...lastFailure };
}

async function runSetupWorktree(): Promise<void> {
  const worktree = NodePath.dirname(import.meta.dirname);

  // Hobotnica runs setup in the background, so agents can start before it ends.
  // `setup-running` holds this PID and claim token until setup ends with `setup-done`
  // or `setup-failed`, so agents wait instead of racing it with their own `vp i`.
  const markerDir = NodePath.join(worktree, ".hobotnica");
  const runningMarker = NodePath.join(markerDir, "setup-running");
  const doneMarker = NodePath.join(markerDir, "setup-done");
  const failedMarker = NodePath.join(markerDir, "setup-failed");

  const acquisition = await acquireSetupMarker(markerDir);
  if (!acquisition.acquired) {
    const detail =
      acquisition.reason === "reclaim-in-progress"
        ? acquisition.existingPid !== undefined
          ? `pid ${acquisition.existingPid} is reclaiming ${runningMarker}`
          : `${runningMarker} is being reclaimed`
        : acquisition.existingPid !== undefined
          ? `pid ${acquisition.existingPid} holds ${runningMarker}`
          : `${runningMarker} is being initialized`;
    process.stderr.write(`Worktree setup is already running (${detail}).\n`);
    process.exit(1);
  }
  const claim = acquisition.claim;

  if (isSetupMarkerOwned(claim)) {
    NodeFS.rmSync(doneMarker, { force: true });
    NodeFS.rmSync(failedMarker, { force: true });
  }

  let failureDetail = "";
  process.on("uncaughtExceptionMonitor", (error) => {
    failureDetail = error.stack ?? String(error);
  });
  process.on("exit", (code) => {
    finalizeSetupMarker(claim, { exitCode: code, failureDetail });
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
