import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  acquireSetupMarker,
  finalizeSetupMarker,
  hasVpInDirectory,
  isSetupMarkerOwned,
  parseSetupMarker,
  type SetupMarkerFs,
} from "./setup-worktree.ts";

const offline = "i --frozen-lockfile --offline --prefer-offline -- --yes";
const standard = "i --frozen-lockfile -- --yes";
const configHooks = "config --no-agent";
const contractLink = "packages/provider-acp/node_modules/@hobotnica/contracts";

function write(path: string, content: string, mode?: number) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode });
}

function fixtureEnv(root: string, baseEnv: NodeJS.ProcessEnv = process.env) {
  const sanitized = Object.fromEntries(
    Object.entries(baseEnv).filter(
      ([name]) =>
        !/^(?:pnpm|npm)_config_/i.test(name) && name !== "PNPM_HOME" && name !== "VP_GIT_HOOKS",
    ),
  );
  return {
    ...sanitized,
    pnpm_config_store_dir: NodePath.join(root, "store"),
    pnpm_config_cache_dir: NodePath.join(root, "cache"),
  };
}

function fixture(root: string, baseEnv: NodeJS.ProcessEnv = process.env) {
  const parent = NodePath.join(root, "parent");
  const worktree = NodePath.join(root, "worktree");
  const env = fixtureEnv(root, baseEnv);
  NodeFS.mkdirSync(env.pnpm_config_cache_dir);
  for (const checkout of [parent, worktree]) {
    write(
      NodePath.join(checkout, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: { "fixture-dependency": "file:../fixture-dependency.tgz" },
      }),
    );
    write(
      NodePath.join(checkout, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\nstoreDir: ../store\noffline: true\n",
    );
    write(
      NodePath.join(checkout, "packages/contracts/package.json"),
      '{"name":"@hobotnica/contracts","version":"1.0.0"}',
    );
    write(
      NodePath.join(checkout, "packages/contracts/index.js"),
      `module.exports = ${JSON.stringify(NodePath.basename(checkout))};\n`,
    );
    write(
      NodePath.join(checkout, "packages/provider-acp/package.json"),
      '{"name":"@hobotnica/provider-acp","version":"1.0.0","dependencies":{"@hobotnica/contracts":"workspace:*"}}',
    );
  }
  write(
    NodePath.join(root, "package/package.json"),
    '{"name":"fixture-dependency","version":"1.0.0"}',
  );
  NodeChildProcess.execFileSync("tar", ["-czf", "fixture-dependency.tgz", "package"], {
    cwd: root,
  });
  NodeChildProcess.execFileSync("vp", ["i", "--no-frozen-lockfile", "--offline", "--", "--yes"], {
    cwd: parent,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lockfile = NodePath.join(worktree, "pnpm-lock.yaml");
  NodeFS.copyFileSync(NodePath.join(parent, "pnpm-lock.yaml"), lockfile);
  NodeFS.mkdirSync(NodePath.join(worktree, "scripts"));
  NodeFS.copyFileSync(
    new URL("./setup-worktree.ts", import.meta.url),
    NodePath.join(worktree, "scripts/setup-worktree.ts"),
  );
  write(
    NodePath.join(root, "bin/vp"),
    String.raw`#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { MessageChannel } = require('node:worker_threads');
const args = process.argv.slice(2);
const setupPid = Number.parseInt(fs.readFileSync('.hobotnica/setup-running', 'utf8'), 10);
assert.ok(!fs.existsSync('.hobotnica/setup-done'));
assert.ok(!fs.existsSync('.hobotnica/setup-failed'));
fs.appendFileSync('install-calls', args.join(' ') + '\n');
if (args[0] === 'config' && args.includes('--no-agent')) {
  if (process.env.FIXTURE_MODE === 'noop-hooks') {
    process.exit(0);
  }
  fs.mkdirSync('.vite-hooks/_', { recursive: true });
  fs.writeFileSync('.vite-hooks/_/pre-push', '#!/bin/sh\n', { mode: 0o755 });
  fs.chmodSync('.vite-hooks/_/pre-push', 0o755);
  process.exit(0);
}
if (args.includes('--offline')) {
  if (process.env.FIXTURE_MODE === 'cancelled') {
    process.on('SIGTERM', () => process.exit(0));
    new MessageChannel().port1.on('message', () => {});
    process.kill(setupPid, 'SIGTERM');
    return;
  }
  if (process.env.FIXTURE_MODE === 'signaled') {
    process.kill(process.pid, 'SIGTERM');
    return;
  }
  if (process.env.FIXTURE_MODE === 'cache miss') {
    console.error('ERR_PNPM_NO_OFFLINE_TARBALL');
    process.exit(23);
  }
  if (process.env.FIXTURE_MODE === 'hold-until-signal') {
    fs.writeFileSync('.hobotnica/vp-ready', String(process.pid));
    const release = () => {
      const result = spawnSync('vp', args, {
        stdio: 'inherit',
        env: { ...process.env, PATH: process.env.FIXTURE_ORIGINAL_PATH },
      });
      process.exit(result.status ?? 1);
    };
    process.on('SIGUSR1', release);
    new MessageChannel().port1.on('message', () => {});
    return;
  }
}
const result = spawnSync('vp', args, {
  stdio: 'inherit',
  env: { ...process.env, PATH: process.env.FIXTURE_ORIGINAL_PATH },
});
if (result.error) throw result.error;
if (process.env.FIXTURE_MODE === 'remove-modules-yaml') {
  fs.rmSync('node_modules/.modules.yaml', { force: true });
}
process.exitCode = result.status ?? 1;
`,
    0o755,
  );

  return {
    parent,
    worktree,
    lockfile,
    run(
      mode: string,
      path = [NodePath.join(root, "bin"), process.env.PATH].join(NodePath.delimiter),
      extraEnv: NodeJS.ProcessEnv = {},
    ) {
      write(NodePath.join(worktree, ".hobotnica/setup-done"), "stale");
      write(NodePath.join(worktree, ".hobotnica/setup-failed"), "stale");
      const result = NodeChildProcess.spawnSync(process.execPath, ["scripts/setup-worktree.ts"], {
        cwd: worktree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...env,
          ...extraEnv,
          HOBOTNICA_PROJECT_ROOT: parent,
          PATH: path,
          FIXTURE_ORIGINAL_PATH: process.env.PATH,
          FIXTURE_MODE: mode,
        },
      });
      if (result.error) throw result.error;
      expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-running"))).toBe(false);
      return {
        ...result,
        calls: NodeFS.readFileSync(NodePath.join(worktree, "install-calls"), "utf8")
          .trimEnd()
          .split("\n"),
        done: NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-done")),
        failed: NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-failed")),
      };
    },
  };
}

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("setup-worktree", () => {
  it.each([
    { mode: "matching lockfile", calls: [offline] },
    { mode: "cache miss", calls: [offline, standard] },
    { mode: "mismatched lockfile", calls: [standard] },
    { mode: "cold store", calls: [standard] },
  ])("installs checkout-local dependencies with $mode", ({ mode, calls }) => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { parent, worktree, lockfile, run } = fixture(temp.path);
    if (mode === "mismatched lockfile")
      NodeFS.appendFileSync(lockfile, "\n# Different lockfile hash\n");
    if (mode === "cold store")
      NodeFS.rmSync(NodePath.join(temp.path, "store"), { recursive: true });
    const parentLink = NodePath.join(parent, contractLink);
    const parentLinkBefore = NodeFS.lstatSync(parentLink);

    const result = run(mode);

    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toEqual(calls);
    expect(result.done).toBe(true);
    expect(result.failed).toBe(false);
    if (mode === "cache miss") {
      expect(result.stderr).toContain("ERR_PNPM_NO_OFFLINE_TARBALL");
      expect(result.stderr).toContain("Retrying standard install.");
    }
    const resolveContract = (checkout: string) =>
      NodeChildProcess.execFileSync(
        process.execPath,
        ["-p", "require.resolve('@hobotnica/contracts')"],
        {
          cwd: NodePath.join(checkout, "packages/provider-acp"),
          encoding: "utf8",
        },
      ).trim();
    expect(resolveContract(worktree)).toBe(
      NodeFS.realpathSync(NodePath.join(worktree, "packages/contracts/index.js")),
    );
    expect(resolveContract(parent)).toBe(
      NodeFS.realpathSync(NodePath.join(parent, "packages/contracts/index.js")),
    );
    expect(NodeFS.lstatSync(parentLink).ino).toBe(parentLinkBefore.ino);
  });

  it.each(["linked", "absent", "kept", "looped"])(
    "handles the project root's .repos when %s",
    (mode) => {
      using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
      const { parent, worktree, run } = fixture(temp.path);
      const parentRepos = NodePath.join(parent, ".repos");
      const worktreeRepos = NodePath.join(worktree, ".repos");
      if (mode === "looped") NodeFS.symlinkSync(parentRepos, parentRepos);
      else if (mode !== "absent") write(NodePath.join(parentRepos, "effect/LLMS.md"), "parent\n");
      if (mode === "kept") write(NodePath.join(worktreeRepos, "effect/LLMS.md"), "private\n");

      const result = run("matching lockfile");

      expect(result.status, result.stderr).toBe(0);
      expect(result.done).toBe(true);
      const link = NodeFS.lstatSync(worktreeRepos, { throwIfNoEntry: false });
      if (mode === "absent" || mode === "looped") {
        expect(link).toBeUndefined();
        return;
      }
      expect(link?.isSymbolicLink()).toBe(mode === "linked");
      expect(NodeFS.readFileSync(NodePath.join(worktreeRepos, "effect/LLMS.md"), "utf8")).toBe(
        mode === "linked" ? "parent\n" : "private\n",
      );
      if (mode === "linked")
        expect(NodeFS.realpathSync(worktreeRepos)).toBe(NodeFS.realpathSync(parentRepos));
    },
  );

  it("falls back to the project root's vp and links its env files", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { parent, worktree, run } = fixture(temp.path);
    const localVp = NodePath.join(parent, "node_modules/.bin/vp");
    NodeFS.mkdirSync(NodePath.dirname(localVp), { recursive: true });
    NodeFS.renameSync(NodePath.join(temp.path, "bin/vp"), localVp);
    write(NodePath.join(parent, ".env.local"), "LOCAL=1\n");
    // Only what the setup shell and the fake vp's shebang need, and no vp.
    const bin = NodePath.join(temp.path, "minimal-bin");
    NodeFS.mkdirSync(bin);
    NodeFS.symlinkSync(process.execPath, NodePath.join(bin, "node"));
    NodeFS.symlinkSync("/usr/bin/env", NodePath.join(bin, "env"));

    const result = run("matching lockfile", bin);

    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toEqual([offline]);
    expect(NodeFS.readlinkSync(NodePath.join(worktree, ".env.local"))).toBe(
      NodePath.join(parent, ".env.local"),
    );
  });

  it.each(["cancelled", "signaled"])("aborts a %s offline attempt without falling back", (mode) => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { worktree, run } = fixture(temp.path);

    const result = run(mode);

    expect(result.status, result.stderr).toBe(1);
    expect(result.calls).toEqual([offline]);
    expect(result.done).toBe(false);
    expect(
      NodeFS.readFileSync(NodePath.join(worktree, ".hobotnica/setup-failed"), "utf8"),
    ).toContain("Cancelled by SIGTERM.");
  });

  it("isolates fixture installs from inherited pnpm/npm store config", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { parent, worktree, run } = fixture(temp.path, {
      ...process.env,
      pnpm_config_store_dir: "/nonexistent/foreign-pnpm-store",
      npm_config_store_dir: "/nonexistent/foreign-npm-store",
      PNPM_HOME: "/nonexistent/pnpm-home",
    });

    const result = run("matching lockfile");

    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toEqual([offline]);
    const modulesYaml = JSON.parse(
      NodeFS.readFileSync(NodePath.join(worktree, "node_modules/.modules.yaml"), "utf8"),
    );
    const parentModulesYaml = JSON.parse(
      NodeFS.readFileSync(NodePath.join(parent, "node_modules/.modules.yaml"), "utf8"),
    );
    expect(modulesYaml.storeDir).toContain(NodePath.join(temp.path, "store"));
    expect(parentModulesYaml.storeDir).toContain(NodePath.join(temp.path, "store"));
  });

  it("materializes missing .vite-hooks/_/pre-push shims via vp config --no-agent", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { worktree, run } = fixture(temp.path);
    write(NodePath.join(worktree, ".vite-hooks/pre-push"), "#!/bin/sh\n", 0o755);

    const first = run("matching lockfile");

    expect(first.status, first.stderr).toBe(0);
    expect(first.calls).toEqual([offline, configHooks]);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".vite-hooks/_/pre-push"))).toBe(true);

    NodeFS.rmSync(NodePath.join(worktree, "install-calls"));
    const second = run("matching lockfile");

    expect(second.status, second.stderr).toBe(0);
    expect(second.calls).toEqual([offline]);
  });

  it("reconfigures a non-executable mode-0644 pre-push shim and fails if it stays non-executable", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { worktree, run } = fixture(temp.path);
    const shim = NodePath.join(worktree, ".vite-hooks/_/pre-push");
    write(NodePath.join(worktree, ".vite-hooks/pre-push"), "#!/bin/sh\n", 0o755);
    write(shim, "#!/bin/sh\n", 0o644);
    NodeFS.chmodSync(shim, 0o644);

    const failed = run("noop-hooks");

    expect(failed.status, failed.stderr).not.toBe(0);
    expect(failed.calls).toEqual([offline, configHooks]);
    expect(failed.done).toBe(false);
    expect(failed.failed).toBe(true);
    expect(failed.stderr).toContain("missing or not executable after `vp config --no-agent`");
    expect(
      NodeFS.readFileSync(NodePath.join(worktree, ".hobotnica/setup-failed"), "utf8"),
    ).toContain("VP_GIT_HOOKS=0");

    NodeFS.rmSync(NodePath.join(worktree, "install-calls"));
    const repaired = run("matching lockfile");

    expect(repaired.status, repaired.stderr).toBe(0);
    expect(repaired.calls).toEqual([offline, configHooks]);
    expect(repaired.done).toBe(true);
    expect(repaired.failed).toBe(false);
    expect(() => NodeFS.accessSync(shim, NodeFS.constants.X_OK)).not.toThrow();
  });

  it("respects VP_GIT_HOOKS=0 without failing when the pre-push shim is absent", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { worktree, run } = fixture(temp.path);
    write(NodePath.join(worktree, ".vite-hooks/pre-push"), "#!/bin/sh\n", 0o755);

    const result = run("noop-hooks", undefined, { VP_GIT_HOOKS: "0" });

    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toEqual([offline]);
    expect(result.done).toBe(true);
    expect(result.failed).toBe(false);
    expect(result.stderr).toContain("Skipping git hook setup because VP_GIT_HOOKS=0.");
    expect(NodeFS.existsSync(NodePath.join(worktree, ".vite-hooks/_/pre-push"))).toBe(false);
  });

  it("requires HOBOTNICA_PROJECT_ROOT and ignores legacy T3CODE_PROJECT_ROOT", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const worktree = NodePath.join(temp.path, "worktree");
    NodeFS.mkdirSync(NodePath.join(worktree, "scripts"), { recursive: true });
    NodeFS.copyFileSync(
      new URL("./setup-worktree.ts", import.meta.url),
      NodePath.join(worktree, "scripts/setup-worktree.ts"),
    );
    const { HOBOTNICA_PROJECT_ROOT: _ignored, ...restEnv } = process.env;
    const result = NodeChildProcess.spawnSync(process.execPath, ["scripts/setup-worktree.ts"], {
      cwd: worktree,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...restEnv, T3CODE_PROJECT_ROOT: temp.path },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HOBOTNICA_PROJECT_ROOT is not set");
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-failed"))).toBe(true);
  });

  it("prevents overlapping setup runs from clobbering markers and reclaims stale PID locks", async () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { parent, worktree } = fixture(temp.path);
    const env = {
      ...fixtureEnv(temp.path),
      HOBOTNICA_PROJECT_ROOT: parent,
      PATH: [NodePath.join(temp.path, "bin"), process.env.PATH].join(NodePath.delimiter),
      FIXTURE_ORIGINAL_PATH: process.env.PATH,
    };

    // Seed a stale dead PID in setup-running; the first real invocation must reclaim it.
    write(NodePath.join(worktree, ".hobotnica/setup-running"), "999999999\n");

    const first = NodeChildProcess.spawn(process.execPath, ["scripts/setup-worktree.ts"], {
      cwd: worktree,
      env: { ...env, FIXTURE_MODE: "hold-until-signal" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const readyPath = NodePath.join(worktree, ".hobotnica/vp-ready");
    const firstDone = new Promise<number | null>((resolve) => {
      first.once("close", (code) => resolve(code));
    });
    const vpPid = await new Promise<number>((resolve, reject) => {
      const watcher = NodeFS.watch(NodePath.join(worktree, ".hobotnica"), () => {
        if (!NodeFS.existsSync(readyPath)) return;
        const pidText = NodeFS.readFileSync(readyPath, "utf8").trim();
        if (pidText.length > 0) {
          watcher.close();
          resolve(Number.parseInt(pidText, 10));
        }
      });
      first.once("close", (code) => {
        watcher.close();
        reject(new Error(`First setup exited early with code ${String(code)}`));
      });
      if (NodeFS.existsSync(readyPath)) {
        const pidText = NodeFS.readFileSync(readyPath, "utf8").trim();
        if (pidText.length > 0) {
          watcher.close();
          resolve(Number.parseInt(pidText, 10));
        }
      }
    });

    // Launch a concurrent second setup while the first holds setup-running.
    const second = NodeChildProcess.spawnSync(process.execPath, ["scripts/setup-worktree.ts"], {
      cwd: worktree,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, FIXTURE_MODE: "matching lockfile" },
    });
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("Worktree setup is already running");
    // Second process must NOT disturb setup-running or write setup-failed.
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-running"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-failed"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-done"))).toBe(false);

    // Release the first setup's vp stub and confirm exactly one terminal marker (setup-done).
    process.kill(vpPid, "SIGUSR1");
    expect(await firstDone).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-running"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-reclaim.lock"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-done"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(worktree, ".hobotnica/setup-failed"))).toBe(false);
    expect(
      NodeFS.readFileSync(NodePath.join(worktree, "install-calls"), "utf8").trimEnd().split("\n"),
    ).toEqual([offline]);
  });

  it("serializes concurrent stale marker reclamation so exactly one contender owns setup-running", async () => {
    const createMemoryFs = (initialFiles: Record<string, { content: string; mtimeMs: number }>) => {
      const files = new Map<string, { content: string; mtimeMs: number }>(
        Object.entries(initialFiles),
      );
      const removedRunningContents: Array<string> = [];
      let currentTime = 10_000;
      const errno = (code: string, path: string): NodeJS.ErrnoException =>
        Object.assign(new Error(`${code}: ${path}`), { code });
      const fs: SetupMarkerFs = {
        mkdirSync: () => undefined,
        readFileSync: (path) => {
          const entry = files.get(path);
          if (!entry) throw errno("ENOENT", path);
          return entry.content;
        },
        writeFileSync: (path, data, options) => {
          if (options?.flag === "wx" && files.has(path)) throw errno("EEXIST", path);
          files.set(path, { content: data, mtimeMs: currentTime });
        },
        linkSync: (existingPath, newPath) => {
          const source = files.get(existingPath);
          if (!source) throw errno("ENOENT", existingPath);
          if (files.has(newPath)) throw errno("EEXIST", newPath);
          files.set(newPath, { content: source.content, mtimeMs: source.mtimeMs });
        },
        rmSync: (path, options) => {
          const existing = files.get(path);
          if (!existing) {
            if (options?.force) return;
            throw errno("ENOENT", path);
          }
          if (path.endsWith("/setup-running")) removedRunningContents.push(existing.content);
          files.delete(path);
        },
        statSync: (path) => {
          const entry = files.get(path);
          if (!entry) throw errno("ENOENT", path);
          return { mtimeMs: entry.mtimeMs };
        },
      };
      return {
        fs,
        files,
        removedRunningContents,
        now: () => currentTime,
        advanceTime: (ms: number) => {
          currentTime += ms;
        },
      };
    };

    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    // Schedule 1: Both contenders observe the exact same stale legacy PID marker before either reclaims.
    const markerDir = "/worktree/.hobotnica";
    const runningPath = `${markerDir}/setup-running`;
    const reclaimLockPath = `${markerDir}/setup-reclaim.lock`;
    const donePath = `${markerDir}/setup-done`;
    const failedPath = `${markerDir}/setup-failed`;
    const livePids = new Set<number>([1001, 1002]);
    const mem1 = createMemoryFs({ [runningPath]: { content: "999999999\n", mtimeMs: 1_000 } });
    const observedA = deferred();
    const observedB = deferred();
    const releaseA = deferred();
    const releaseB = deferred();
    const installs: Array<string> = [];

    const contenderA = acquireSetupMarker(markerDir, {
      fs: mem1.fs,
      pid: 1001,
      claimId: "claim-a",
      isPidAlive: (pid) => livePids.has(pid),
      now: mem1.now,
      delay: async () => {},
      onBeforeReclaim: async (raw) => {
        expect(raw).toBe("999999999\n");
        observedA.resolve();
        await releaseA.promise;
      },
    });
    const contenderB = acquireSetupMarker(markerDir, {
      fs: mem1.fs,
      pid: 1002,
      claimId: "claim-b",
      isPidAlive: (pid) => livePids.has(pid),
      now: mem1.now,
      delay: async () => {},
      onBeforeReclaim: async (raw) => {
        expect(raw).toBe("999999999\n");
        observedB.resolve();
        await releaseB.promise;
      },
    });

    await Promise.all([observedA.promise, observedB.promise]);
    releaseB.resolve();
    const resultB = await contenderB;
    expect(resultB.acquired).toBe(true);
    if (resultB.acquired) installs.push(resultB.claim.claimId);

    // Now release A after B has already reclaimed setup-running and released setup-reclaim.lock.
    releaseA.resolve();
    const resultA = await contenderA;
    expect(resultA).toEqual({ acquired: false, reason: "already-running", existingPid: 1002 });
    expect(installs).toEqual(["claim-b"]);
    expect(mem1.files.get(runningPath)?.content).toBe("1002\nclaim-b\n");
    expect(mem1.files.has(reclaimLockPath)).toBe(false);
    // Only the initial dead marker was ever removed; B's live marker was never unlinked.
    expect(mem1.removedRunningContents).toEqual(["999999999\n"]);

    // Schedule 2: B holds setup-reclaim.lock while A attempts reclamation; A backs off and sees B's live claim.
    const mem2 = createMemoryFs({ [runningPath]: { content: "999999999\n", mtimeMs: 1_000 } });
    const bHoldingLock = deferred();
    const releaseBFromLock = deferred();
    const aObservedStale = deferred();
    const releaseAIntoLock = deferred();

    const lockWinner = acquireSetupMarker(markerDir, {
      fs: mem2.fs,
      pid: 1002,
      claimId: "claim-b",
      isPidAlive: (pid) => livePids.has(pid),
      now: mem2.now,
      delay: async () => {},
      onReclaimLockAcquired: async () => {
        bHoldingLock.resolve();
        await releaseBFromLock.promise;
      },
    });
    await bHoldingLock.promise;
    expect(mem2.files.get(reclaimLockPath)?.content).toBe("1002\nclaim-b\n");

    const lockContender = acquireSetupMarker(markerDir, {
      fs: mem2.fs,
      pid: 1001,
      claimId: "claim-a",
      isPidAlive: (pid) => livePids.has(pid),
      now: mem2.now,
      delay: async () => {
        // Release B once A sees the live reclaim lock and yields.
        releaseBFromLock.resolve();
        await lockWinner;
      },
      onBeforeReclaim: async () => {
        aObservedStale.resolve();
        await releaseAIntoLock.promise;
      },
    });
    await aObservedStale.promise;
    releaseAIntoLock.resolve();

    const [winnerResult, contenderResult] = await Promise.all([lockWinner, lockContender]);
    expect(winnerResult.acquired).toBe(true);
    expect(contenderResult).toEqual({
      acquired: false,
      reason: "already-running",
      existingPid: 1002,
    });
    expect(mem2.files.get(runningPath)?.content).toBe("1002\nclaim-b\n");
    expect(mem2.files.has(reclaimLockPath)).toBe(false);
    expect(mem2.removedRunningContents).toEqual(["999999999\n"]);

    // Schedule 3: A displaced owner never publishes terminal markers or unlinks another owner's live marker.
    const mem3 = createMemoryFs({});
    const firstOwner = await acquireSetupMarker(markerDir, {
      fs: mem3.fs,
      pid: 1001,
      claimId: "claim-old",
      isPidAlive: (pid) => livePids.has(pid),
      now: mem3.now,
      delay: async () => {},
    });
    expect(firstOwner.acquired).toBe(true);
    if (!firstOwner.acquired) throw new Error("expected firstOwner to acquire");
    expect(isSetupMarkerOwned(firstOwner.claim, mem3.fs)).toBe(true);

    // Externally replace setup-running with a new live owner.
    mem3.files.set(runningPath, { content: "1002\nclaim-new\n", mtimeMs: mem3.now() });
    expect(isSetupMarkerOwned(firstOwner.claim, mem3.fs)).toBe(false);
    expect(finalizeSetupMarker(firstOwner.claim, { exitCode: 0, failureDetail: "" }, mem3.fs)).toBe(
      false,
    );
    expect(mem3.files.get(runningPath)?.content).toBe("1002\nclaim-new\n");
    expect(mem3.files.has(donePath)).toBe(false);
    expect(mem3.files.has(failedPath)).toBe(false);

    // The active owner finalizes cleanly and removes its own marker.
    expect(
      finalizeSetupMarker(
        { ...firstOwner.claim, pid: 1002, claimId: "claim-new", content: "1002\nclaim-new\n" },
        { exitCode: 0, failureDetail: "" },
        mem3.fs,
      ),
    ).toBe(true);
    expect(mem3.files.has(runningPath)).toBe(false);
    expect(mem3.files.has(donePath)).toBe(true);
  });

  it("treats fresh incomplete markers as indeterminate and recovers aged markers and dead reclaim locks", async () => {
    expect(parseSetupMarker("")).toEqual({ kind: "incomplete" });
    expect(parseSetupMarker("123")).toEqual({ kind: "incomplete" });
    expect(parseSetupMarker("12345\n\n")).toEqual({ kind: "incomplete" });
    expect(parseSetupMarker("12345\n")).toEqual({ kind: "complete", pid: 12345 });
    expect(parseSetupMarker("12345\nclaim-xyz\n")).toEqual({
      kind: "complete",
      pid: 12345,
      claimId: "claim-xyz",
    });

    const markerDir = "/worktree/.hobotnica";
    const runningPath = `${markerDir}/setup-running`;
    const reclaimLockPath = `${markerDir}/setup-reclaim.lock`;
    let currentTime = 5_000;
    const files = new Map<string, { content: string; mtimeMs: number }>();
    const errno = (code: string, path: string): NodeJS.ErrnoException =>
      Object.assign(new Error(`${code}: ${path}`), { code });
    const memFs: SetupMarkerFs = {
      mkdirSync: () => undefined,
      readFileSync: (path) => {
        const entry = files.get(path);
        if (!entry) throw errno("ENOENT", path);
        return entry.content;
      },
      writeFileSync: (path, data, options) => {
        if (options?.flag === "wx" && files.has(path)) throw errno("EEXIST", path);
        files.set(path, { content: data, mtimeMs: currentTime });
      },
      linkSync: (existingPath, newPath) => {
        const source = files.get(existingPath);
        if (!source) throw errno("ENOENT", existingPath);
        if (files.has(newPath)) throw errno("EEXIST", newPath);
        files.set(newPath, { content: source.content, mtimeMs: source.mtimeMs });
      },
      rmSync: (path, options) => {
        if (!files.has(path) && !options?.force) throw errno("ENOENT", path);
        files.delete(path);
      },
      statSync: (path) => {
        const entry = files.get(path);
        if (!entry) throw errno("ENOENT", path);
        return { mtimeMs: entry.mtimeMs };
      },
    };

    // Fresh empty marker must NOT be unlinked as dead; once writer finishes, live PID is observed.
    files.set(runningPath, { content: "", mtimeMs: currentTime });
    let retryCount = 0;
    const observedAfterWrite = await acquireSetupMarker(markerDir, {
      fs: memFs,
      pid: 2002,
      claimId: "claim-2",
      isPidAlive: (pid) => pid === 2001 || pid === 2002,
      now: () => currentTime,
      maxAttempts: 4,
      incompleteGraceMs: 5_000,
      delay: async () => {
        retryCount++;
        if (retryCount === 1) {
          files.set(runningPath, { content: "2001\nclaim-1\n", mtimeMs: currentTime });
        }
      },
    });
    expect(observedAfterWrite).toEqual({
      acquired: false,
      reason: "already-running",
      existingPid: 2001,
    });
    expect(files.get(runningPath)?.content).toBe("2001\nclaim-1\n");

    // Fresh partial marker that never finishes fails closed without unlinking.
    files.set(runningPath, { content: "200", mtimeMs: currentTime });
    const stayedPartial = await acquireSetupMarker(markerDir, {
      fs: memFs,
      pid: 2002,
      claimId: "claim-2",
      isPidAlive: (pid) => pid === 2002,
      now: () => currentTime,
      maxAttempts: 3,
      incompleteGraceMs: 5_000,
      delay: async () => {
        currentTime += 10;
      },
    });
    expect(stayedPartial).toEqual({ acquired: false, reason: "initializing" });
    expect(files.get(runningPath)?.content).toBe("200");

    // Once aged past incompleteGraceMs (and even with a dead setup-reclaim.lock), it is safely reclaimed.
    files.set(reclaimLockPath, { content: "888888888\ndead-reclaim\n", mtimeMs: currentTime });
    currentTime += 6_000;
    const reclaimed = await acquireSetupMarker(markerDir, {
      fs: memFs,
      pid: 2002,
      claimId: "claim-2",
      isPidAlive: (pid) => pid === 2002,
      now: () => currentTime,
      maxAttempts: 5,
      incompleteGraceMs: 5_000,
      delay: async () => {},
    });
    expect(reclaimed.acquired).toBe(true);
    expect(files.get(runningPath)?.content).toBe("2002\nclaim-2\n");
    expect(files.has(reclaimLockPath)).toBe(false);
  });

  it("completes with setup-done when post-install .modules.yaml is missing", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-setup-"));
    const { run } = fixture(temp.path);

    const result = run("remove-modules-yaml");

    expect(result.status, result.stderr).toBe(0);
    expect(result.done).toBe(true);
    expect(result.failed).toBe(false);
    expect(result.stderr).toContain("Skipping cross-device pnpm store check");
  });

  it("discovers vp.cmd and vp.exe shims on win32", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-vp-win-"));
    const cmdDir = NodePath.join(temp.path, "cmd");
    const exeDir = NodePath.join(temp.path, "exe");
    const emptyDir = NodePath.join(temp.path, "empty");
    write(NodePath.join(cmdDir, "vp.cmd"), "@echo off\r\n");
    write(NodePath.join(exeDir, "vp.exe"), "");
    NodeFS.mkdirSync(emptyDir, { recursive: true });

    expect(hasVpInDirectory(cmdDir, "win32")).toBe(true);
    expect(hasVpInDirectory(exeDir, "win32")).toBe(true);
    expect(hasVpInDirectory(emptyDir, "win32")).toBe(false);
    expect(hasVpInDirectory(cmdDir, "linux")).toBe(false);
  });
});
