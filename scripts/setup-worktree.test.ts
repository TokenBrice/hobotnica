import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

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
const setupPid = Number(fs.readFileSync('.hobotnica/setup-running', 'utf8'));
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
}
const result = spawnSync('vp', args, {
  stdio: 'inherit',
  env: { ...process.env, PATH: process.env.FIXTURE_ORIGINAL_PATH },
});
if (result.error) throw result.error;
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
});
