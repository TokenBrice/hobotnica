import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const PACKAGING_DIR = NodePath.join(REPO_ROOT, "packaging", "linux");
const INSTALL_SCRIPT = NodePath.join(PACKAGING_DIR, "install-user-service.sh");
const CLI_SCRIPT = NodePath.join(PACKAGING_DIR, "hobotnica.sh");
const OPEN_SCRIPT = NodePath.join(PACKAGING_DIR, "hobotnica-open.sh");
const SERVICE_TEMPLATE = NodePath.join(PACKAGING_DIR, "hobotnica.service");
const DESKTOP_TEMPLATE = NodePath.join(PACKAGING_DIR, "hobotnica.desktop");
const HYPRLAND_RULES = NodePath.join(PACKAGING_DIR, "hyprland-rules.lua");
const LEGACY_HYPRLAND_RULES = NodePath.join(PACKAGING_DIR, "hyprland-windowrules.conf");
const PACKAGING_README = NodePath.join(PACKAGING_DIR, "README.md");

function runScript(
  script: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = NodeChildProcess.spawnSync("bash", [script, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("Linux production cutover packaging", () => {
  it("passes bash -n syntax validation and ships required executable scripts and templates", () => {
    for (const file of [
      INSTALL_SCRIPT,
      CLI_SCRIPT,
      OPEN_SCRIPT,
      SERVICE_TEMPLATE,
      DESKTOP_TEMPLATE,
      HYPRLAND_RULES,
      PACKAGING_README,
    ]) {
      expect(NodeFS.existsSync(file), `expected ${file} to exist`).toBe(true);
    }
    expect(NodeFS.existsSync(LEGACY_HYPRLAND_RULES)).toBe(false);

    const desktopTemplateText = NodeFS.readFileSync(DESKTOP_TEMPLATE, "utf8");
    expect(desktopTemplateText).toContain("StartupWMClass=@HOBOTNICA_WM_CLASS@");

    const readmeText = NodeFS.readFileSync(PACKAGING_README, "utf8");
    expect(readmeText).not.toContain("chrome-127.0.0.1__3873-Default");
    expect(readmeText).not.toContain("hyprland-windowrules.conf");
    expect(readmeText).not.toContain("exec-once = systemctl");
    expect(readmeText).toContain("hyprland-rules.lua");
    expect(readmeText).toContain("dofile(");
    expect(readmeText).toContain("hobotnica-desktop");
    expect(readmeText).toContain("chrome-127.0.0.1__-Hobotnica");
    expect(readmeText).toContain("HOBOTNICA_LAUNCHER");
    expect(readmeText).toContain("HOBOTNICA_OZONE_PLATFORM");
    expect(readmeText).toContain(
      "systemctl --user import-environment HYPRLAND_INSTANCE_SIGNATURE WAYLAND_DISPLAY",
    );

    for (const script of [CLI_SCRIPT, OPEN_SCRIPT, INSTALL_SCRIPT]) {
      const mode = NodeFS.statSync(script).mode;
      expect(mode & 0o111, `expected ${script} to be executable`).toBeGreaterThan(0);

      const check = NodeChildProcess.spawnSync("bash", ["-n", script], { encoding: "utf8" });
      expect(check.status, check.stderr).toBe(0);
    }
  });

  it.effect(
    "renders hardened hobotnica.service in --dry-run without touching temp HOME or synthetic ~/.t3",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-pkg-home-" });
        const syntheticT3Dir = NodePath.join(tempHome, ".t3", "userdata");
        const syntheticT3Bin = NodePath.join(tempHome, ".t3", "bin");
        NodeFS.mkdirSync(syntheticT3Dir, { recursive: true });
        NodeFS.mkdirSync(syntheticT3Bin, { recursive: true });
        const sentinelPath = NodePath.join(syntheticT3Dir, "statev2.sqlite");
        const sentinelBody = "stock-t3-sentinel-untouched";
        NodeFS.writeFileSync(sentinelPath, sentinelBody, "utf8");
        const sentinelMtimeBefore = NodeFS.statSync(sentinelPath).mtimeMs;

        const distBin = NodePath.join(REPO_ROOT, "apps", "server", "dist", "bin.mjs");
        const stubBin = NodePath.join(tempHome, "stub-bin.mjs");
        if (!NodeFS.existsSync(distBin)) {
          NodeFS.writeFileSync(stubBin, "#!/usr/bin/env node\n", "utf8");
        }

        const hostEnv = yield* HostProcess.Environment;
        const baseEnv: NodeJS.ProcessEnv = {
          HOME: tempHome,
          PATH: `${syntheticT3Bin}:${hostEnv.PATH ?? "/usr/bin:/bin"}`,
          ...(NodeFS.existsSync(distBin) ? {} : { HOBOTNICA_BIN: stubBin }),
        };

        const dryRun = runScript(INSTALL_SCRIPT, ["--dry-run"], baseEnv);
        expect(dryRun.status, dryRun.stderr).toBe(0);

        const rendered = dryRun.stdout;
        expect(rendered).toContain("127.0.0.1");
        expect(rendered).toContain("3873");
        expect(rendered).toContain('Environment="HOBOTNICA_SERVICE_MANAGED=1"');
        expect(rendered).toContain('Environment="HOBOTNICA_CLAUDEVILLE_BRIDGE=0"');
        expect(rendered).toContain('Environment="HOBOTNICA_CLAUDEVILLE_URL=http://127.0.0.1:4000"');
        expect(rendered).toContain('Environment="HOBOTNICA_HYPRLAND_FOCUS=1"');
        expect(rendered).toContain("UMask=0077");
        expect(rendered).toContain("NoNewPrivileges=yes");
        expect(rendered).toMatch(/^OOMScoreAdjust=100$/m);
        expect(rendered).toMatch(/^CPUWeight=1000$/m);
        expect(rendered).toMatch(/^TimeoutStopSec=15s$/m);
        expect(rendered).not.toMatch(/^(MemoryLow|IOWeight)=/m);
        expect(rendered).toContain("PartOf=graphical-session.target");
        expect(rendered).toContain("WantedBy=graphical-session.target");
        expect(rendered).not.toContain("WantedBy=default.target");
        expect(rendered).not.toMatch(/t3code/i);
        expect(rendered).not.toContain(".t3");
        expect(rendered).not.toMatch(/@[A-Z_]+@/);

        // --dry-run must not write any files or disturb the synthetic ~/.t3 sentinel
        expect(NodeFS.existsSync(NodePath.join(tempHome, ".config"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(tempHome, ".local"))).toBe(false);
        expect(NodeFS.readFileSync(sentinelPath, "utf8")).toBe(sentinelBody);
        expect(NodeFS.statSync(sentinelPath).mtimeMs).toBe(sentinelMtimeBefore);

        // --port overrides the listen port cleanly
        const customPort = runScript(INSTALL_SCRIPT, ["--dry-run", "--port", "3910"], baseEnv);
        expect(customPort.status, customPort.stderr).toBe(0);
        expect(customPort.stdout).toContain("--port 3910");
        expect(customPort.stdout).not.toContain(".t3");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "installs a working hobotnica-open with native Wayland flags, unique WMClass, and modified unit backups",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-pkg-install-" });
        const tempHome = NodePath.join(tempRoot, "user home");
        const customDataHome = NodePath.join(tempRoot, "custom data", "hobotnica");
        const spacedBinDir = NodePath.join(tempRoot, "node bin");
        const spacedNodeBin = NodePath.join(spacedBinDir, "node");
        NodeFS.mkdirSync(tempHome, { recursive: true });
        NodeFS.mkdirSync(customDataHome, { recursive: true });
        NodeFS.mkdirSync(spacedBinDir, { recursive: true });
        NodeFS.symlinkSync(process.execPath, spacedNodeBin);

        // Mock bin.mjs verifies `open --print --base-dir <customDataHome>` and emits a minted #nonce URL.
        const mockBin = NodePath.join(tempRoot, "mock bin.mjs");
        NodeFS.writeFileSync(
          mockBin,
          [
            "const args = process.argv.slice(2);",
            "const idx = args.indexOf('--base-dir');",
            "const baseDir = idx >= 0 ? args[idx + 1] : '';",
            `if (args[0] === 'open' && args.includes('--print') && baseDir === ${JSON.stringify(customDataHome)}) {`,
            "  const params = new URLSearchParams({ nonce: 'TESTNONCE' });",
            "  const devUrl = args[args.indexOf('--dev-url') + 1];",
            "  console.log((args.includes('--dev-url') ? devUrl : 'http://127.0.0.1:3873/') + '#' + params);",
            "} else {",
            "  process.exit(2);",
            "}",
          ].join("\n"),
          "utf8",
        );

        // Stub browser records all arguments it receives.
        const browserArgsLog = NodePath.join(tempRoot, "browser-args.txt");
        const stubBrowser = NodePath.join(tempRoot, "stub-browser.sh");
        NodeFS.writeFileSync(
          stubBrowser,
          `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(browserArgsLog)}\n`,
          { encoding: "utf8", mode: 0o755 },
        );

        const hostEnv = yield* HostProcess.Environment;
        const installEnv: NodeJS.ProcessEnv = {
          HOME: tempHome,
          PATH: `${spacedBinDir}:${hostEnv.PATH ?? "/usr/bin:/bin"}`,
          HOBOTNICA_BIN: mockBin,
          HOBOTNICA_DESKTOP_BIN: NodePath.join(tempRoot, "not-built-hobotnica-desktop"),
          HOBOTNICA_HOME: customDataHome,
        };

        const installed = runScript(INSTALL_SCRIPT, ["--no-enable"], installEnv);
        expect(installed.status, installed.stderr).toBe(0);

        const servicePath = NodePath.join(
          tempHome,
          ".config",
          "systemd",
          "user",
          "hobotnica.service",
        );
        const desktopPath = NodePath.join(
          tempHome,
          ".local",
          "share",
          "applications",
          "hobotnica.desktop",
        );
        const openBinPath = NodePath.join(tempHome, ".local", "bin", "hobotnica-open");

        const serviceText = NodeFS.readFileSync(servicePath, "utf8");
        const desktopText = NodeFS.readFileSync(desktopPath, "utf8");
        const openText = NodeFS.readFileSync(openBinPath, "utf8");

        // Spaces in paths produce properly quoted ExecStart=, Environment=, and Exec= lines.
        expect(serviceText).toContain(
          `ExecStart="${NodeFS.realpathSync(spacedNodeBin)}" "${mockBin}" serve --host 127.0.0.1 --port 3873 --no-browser`,
        );
        expect(serviceText).toContain(`Environment="HOBOTNICA_HOME=${customDataHome}"`);
        expect(serviceText).toContain('Environment="PATH=');
        expect(serviceText).not.toContain("TimeoutStartSec=");
        expect(serviceText).toContain("\nOOMPolicy=continue\n");
        expect(desktopText).toContain(`Exec="${openBinPath}" --desktop-entry %u\n`);
        expect(desktopText).toContain("MimeType=x-scheme-handler/hobotnica;");
        expect(desktopText).toContain("Actions=OpenCockpit;OpenOldestNeedsYou;");
        expect(desktopText).toContain(
          `[Desktop Action OpenCockpit]\nName=Open Cockpit\nExec="${openBinPath}"\n`,
        );
        expect(desktopText).toContain(
          `[Desktop Action OpenOldestNeedsYou]\nName=Open oldest Needs You\nExec="${openBinPath}" --needs-you\n`,
        );
        expect(desktopText).toContain("StartupWMClass=chrome-127.0.0.1__-Hobotnica");
        expect(serviceText).not.toMatch(/@[A-Z_]+@/);
        expect(desktopText).not.toMatch(/@[A-Z_]+@/);
        expect(openText).not.toContain("@HOBOTNICA_BIN@");
        expect(openText).not.toContain("@NODE_BIN@");
        expect(openText).not.toContain("@HOBOTNICA_HOME@");
        expect(openText).not.toContain("@HOBOTNICA_DESKTOP_BIN@");

        // Validate rendered systemd unit and desktop entry if system tools are available.
        const sdCheck = NodeChildProcess.spawnSync(
          "systemd-analyze",
          ["--user", "verify", servicePath],
          {
            encoding: "utf8",
          },
        );
        if (sdCheck.error === undefined) {
          expect(sdCheck.status, sdCheck.stderr).toBe(0);
        }
        const desktopCheck = NodeChildProcess.spawnSync("desktop-file-validate", [desktopPath], {
          encoding: "utf8",
        });
        if (desktopCheck.error === undefined) {
          expect(desktopCheck.status, desktopCheck.stderr).toBe(0);
        }

        // 1. auto + no WAYLAND_DISPLAY -> unique profile/class flags, no forced ozone flag.
        const launchNoWayland = NodeChildProcess.spawnSync(openBinPath, [], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
          },
          encoding: "utf8",
        });
        expect(launchNoWayland.status, launchNoWayland.stderr).toBe(0);

        const noWaylandArgs = NodeFS.readFileSync(browserArgsLog, "utf8").trim().split("\n");
        const appUrl = () =>
          NodeFS.readFileSync(browserArgsLog, "utf8")
            .split("\n")
            .find((arg) => arg.startsWith("--app="))!
            .slice("--app=".length);
        expect(appUrl()).toBe("http://127.0.0.1:3873/#nonce=TESTNONCE");
        expect(noWaylandArgs).toContain(`--user-data-dir=${customDataHome}/chrome-profile`);
        expect(noWaylandArgs).toContain("--profile-directory=Hobotnica");
        expect(noWaylandArgs).toContain("--class=Hobotnica");
        expect(noWaylandArgs).toContain("--no-first-run");
        expect(noWaylandArgs).toContain("--no-default-browser-check");
        expect(noWaylandArgs).toContain("--new-window");
        expect(noWaylandArgs).not.toContain("--ozone-platform=wayland");
        expect(noWaylandArgs).not.toContain("--ozone-platform=x11");

        const launchChromium = (args: string[], env?: NodeJS.ProcessEnv) =>
          NodeChildProcess.spawnSync(OPEN_SCRIPT, args, {
            cwd: tempHome,
            env: {
              HOME: tempHome,
              PATH: "/usr/bin:/bin",
              HOBOTNICA_HOME: customDataHome,
              HOBOTNICA_NODE_BIN: spacedNodeBin,
              HOBOTNICA_BIN: mockBin,
              HOBOTNICA_LAUNCHER: "chrome",
              HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
              ...env,
            },
            encoding: "utf8",
          });
        const profile = NodePath.join(customDataHome, "chrome-profile");
        expect(NodeFS.statSync(profile).mode & 0o777).toBe(0o700);
        NodeFS.chmodSync(profile, 0o755);
        const unsafe = launchChromium([]);
        expect(unsafe.status).toBe(1);
        expect(unsafe.stderr).not.toContain("TESTNONCE");
        expect(NodeFS.readFileSync(browserArgsLog, "utf8").trim().split("\n")).toEqual(
          noWaylandArgs,
        );
        NodeFS.chmodSync(profile, 0o700);

        const noNodeBin = NodePath.join(tempRoot, "no-node");
        NodeFS.mkdirSync(noNodeBin);
        for (const tool of ["bash", "id", "getent", "cut", "realpath", "mkdir", "stat", "tail"]) {
          NodeFS.symlinkSync(`/usr/bin/${tool}`, NodePath.join(noNodeBin, tool));
        }
        NodeFS.writeFileSync(
          NodePath.join(noNodeBin, "hobotnica"),
          "#!/bin/bash\necho 'http://127.0.0.1:3873/#nonce=WITHOUTNODE'\n",
          { mode: 0o755 },
        );
        const withoutNode = launchChromium([], { PATH: noNodeBin, HOBOTNICA_NODE_BIN: "" });
        expect(withoutNode.status, withoutNode.stderr).toBe(0);
        expect(appUrl()).toBe("http://127.0.0.1:3873/#nonce=WITHOUTNODE");

        const nodeArgs = NodePath.join(tempRoot, "node-args");
        const nodeWrapper = NodePath.join(tempRoot, "node-wrapper");
        NodeFS.writeFileSync(
          nodeWrapper,
          `#!/bin/bash\nprintf '%s\\n' "$@" >> "${nodeArgs}"\nexec "${spacedNodeBin}" "$@"\n`,
          { mode: 0o755 },
        );
        const direct = launchChromium(["--thread", "demo"], { HOBOTNICA_NODE_BIN: nodeWrapper });
        expect(NodeFS.readFileSync(nodeArgs, "utf8")).not.toContain("TESTNONCE");
        expect(direct.status, direct.stderr).toBe(0);
        expect(appUrl()).toBe("http://127.0.0.1:3873/#nonce=TESTNONCE&thread=demo");
        expect(NodeFS.readdirSync(profile)).toEqual([]);
        const devUrl = "http://127.0.0.1:5833/";
        const dev = launchChromium(["--thread", "demo", "--dev-url", devUrl], {
          HOBOTNICA_PORT: "5833",
        });
        expect(dev.status, dev.stderr).toBe(0);
        const devArgs = NodeFS.readFileSync(browserArgsLog, "utf8");
        expect(appUrl()).toBe(`${devUrl}#nonce=TESTNONCE&thread=demo`);
        expect(devArgs).not.toContain("--dev-url");
        for (const args of [
          ...["", " ", "-demo", "demo\n", "a\u0085b", "🦑".repeat(513)].map((id) => [
            "--thread",
            id,
          ]),
          ["--flag", "hobotnica://thread/demo"],
          ["--thread", "demo", "hobotnica://thread/demo"],
          ["--thread", "hobotnica://thread/demo"],
          ["--needs-you", "--desktop-entry", "hobotnica://thread/demo"],
          ...[
            "",
            "a/b",
            "a?b",
            "a#b",
            "a\n",
            "a%",
            "%FF",
            "%00",
            "%0A",
            "%C2%85",
            "-demo",
            "%2Ddemo",
            "a".repeat(513),
          ].map((segment) => ["--desktop-entry", `hobotnica://thread/${segment}`]),
        ]) {
          const invalid = launchChromium(args);
          expect(invalid.status, JSON.stringify(args)).toBe(1);
        }
        expect(NodeFS.readFileSync(browserArgsLog, "utf8")).toBe(devArgs);

        const clicked = launchChromium(["--needs-you"]);
        expect(clicked.status, clicked.stderr).toBe(0);
        const clickedArgs = NodeFS.readFileSync(browserArgsLog, "utf8").trim().split("\n");
        expect(appUrl()).toBe("http://127.0.0.1:3873/#nonce=TESTNONCE&attention=oldest");
        expect(clickedArgs).not.toContain("--needs-you");
        const explicit = launchChromium(["--needs-you", "--thread", "demo"]);
        expect(explicit.status, explicit.stderr).toBe(0);
        expect(appUrl()).toBe("http://127.0.0.1:3873/#nonce=TESTNONCE&thread=demo");

        const uriThreadId = `thread:delegated-task:command%3Amcp%3A${"c".repeat(150)}`;
        const uriLaunch = NodeChildProcess.spawnSync(
          openBinPath,
          ["--desktop-entry", `hobotnica://thread/${encodeURIComponent(uriThreadId)}`],
          {
            cwd: tempHome,
            env: {
              HOME: tempHome,
              PATH: "/usr/bin:/bin",
              HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
            },
            encoding: "utf8",
          },
        );
        expect(uriLaunch.status, uriLaunch.stderr).toBe(0);
        const fragment = new URLSearchParams(new URL(appUrl()).hash.slice(1));
        expect([...fragment]).toEqual([
          ["nonce", "TESTNONCE"],
          ["thread", uriThreadId],
        ]);

        // 2. auto + WAYLAND_DISPLAY -> appends native Wayland flags AFTER wrapper flags.
        const launchAutoWayland = NodeChildProcess.spawnSync(openBinPath, ["--extra-flag"], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            WAYLAND_DISPLAY: "wayland-1",
            HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
          },
          encoding: "utf8",
        });
        expect(launchAutoWayland.status, launchAutoWayland.stderr).toBe(0);

        const autoWaylandArgs = NodeFS.readFileSync(browserArgsLog, "utf8").trim().split("\n");
        const newWindowIdx = autoWaylandArgs.indexOf("--new-window");
        const ozoneWaylandIdx = autoWaylandArgs.indexOf("--ozone-platform=wayland");
        const disableVulkanIdx = autoWaylandArgs.indexOf("--disable-features=Vulkan");
        expect(newWindowIdx).toBeGreaterThan(-1);
        expect(ozoneWaylandIdx).toBeGreaterThan(newWindowIdx);
        expect(disableVulkanIdx).toBeGreaterThan(newWindowIdx);
        expect(autoWaylandArgs.at(-1)).toBe("--extra-flag");

        // 3. Explicit wayland (even without WAYLAND_DISPLAY) appends Wayland flags.
        const launchForcedWayland = NodeChildProcess.spawnSync(openBinPath, [], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            HOBOTNICA_OZONE_PLATFORM: "wayland",
            HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
          },
          encoding: "utf8",
        });
        expect(launchForcedWayland.status, launchForcedWayland.stderr).toBe(0);
        const forcedWaylandArgs = NodeFS.readFileSync(browserArgsLog, "utf8").trim().split("\n");
        expect(forcedWaylandArgs).toContain("--ozone-platform=wayland");
        expect(forcedWaylandArgs).toContain("--disable-features=Vulkan");

        // 4. Explicit x11 overrides WAYLAND_DISPLAY cleanly.
        const launchForcedX11 = NodeChildProcess.spawnSync(openBinPath, [], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            WAYLAND_DISPLAY: "wayland-1",
            HOBOTNICA_OZONE_PLATFORM: "x11",
            HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
          },
          encoding: "utf8",
        });
        expect(launchForcedX11.status, launchForcedX11.stderr).toBe(0);
        const forcedX11Args = NodeFS.readFileSync(browserArgsLog, "utf8").trim().split("\n");
        expect(forcedX11Args).toContain("--ozone-platform=x11");
        expect(forcedX11Args).not.toContain("--ozone-platform=wayland");
        expect(forcedX11Args).not.toContain("--disable-features=Vulkan");

        // 5. Invalid HOBOTNICA_OZONE_PLATFORM fails non-zero.
        const launchInvalidOzone = NodeChildProcess.spawnSync(openBinPath, [], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            HOBOTNICA_OZONE_PLATFORM: "bogus",
            HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
          },
          encoding: "utf8",
        });
        expect(launchInvalidOzone.status).not.toBe(0);

        // Overwriting a modified hobotnica.service writes a .bak backup and logs a note.
        NodeFS.appendFileSync(servicePath, "# local override\n", "utf8");
        const reinstall = runScript(INSTALL_SCRIPT, ["--no-enable"], installEnv);
        expect(reinstall.status, reinstall.stderr).toBe(0);
        expect(reinstall.stdout).toContain(".bak");
        expect(NodeFS.existsSync(`${servicePath}.bak`)).toBe(true);
        expect(NodeFS.readFileSync(`${servicePath}.bak`, "utf8")).toContain("# local override");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "installs and launches hobotnica-desktop by default when built, with HOBOTNICA_LAUNCHER fallback and guards",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-pkg-desktop-" });
        const tempHome = NodePath.join(tempRoot, "home");
        const customDataHome = NodePath.join(tempRoot, "data", "hobotnica");
        const nodeBinDir = NodePath.join(tempRoot, "bin");
        const stubNode = NodePath.join(nodeBinDir, "node");
        const stubBin = NodePath.join(tempRoot, "bin.mjs");
        const desktopLog = NodePath.join(tempRoot, "desktop-launch.txt");
        const browserLog = NodePath.join(tempRoot, "browser-launch.txt");
        const stubDesktop = NodePath.join(tempRoot, "stub-hobotnica-desktop");
        const stubBrowser = NodePath.join(tempRoot, "stub-browser.sh");
        const stubPeer = NodePath.join(tempRoot, "stub-focus-peer");
        const preflightLog = NodePath.join(tempRoot, "preflight.txt");

        NodeFS.mkdirSync(tempHome, { recursive: true });
        NodeFS.mkdirSync(customDataHome, { recursive: true });
        NodeFS.mkdirSync(nodeBinDir, { recursive: true });
        NodeFS.symlinkSync(process.execPath, stubNode);
        NodeFS.writeFileSync(stubBin, "#!/usr/bin/env node\n", "utf8");
        NodeFS.writeFileSync(stubPeer, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        for (const tool of ["ldconfig", "update-desktop-database", "xdg-mime"]) {
          NodeFS.writeFileSync(
            NodePath.join(nodeBinDir, tool),
            `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> ${JSON.stringify(preflightLog)}\n`,
            { mode: 0o755 },
          );
        }
        NodeFS.writeFileSync(
          stubDesktop,
          [
            "#!/usr/bin/env bash",
            `printf 'HOME=%s\\nHOST=%s\\nPORT=%s\\nNODE=%s\\nBIN=%s\\nARGS=%s\\n' \\`,
            '  "${HOBOTNICA_HOME:-}" "${HOBOTNICA_HOST:-}" "${HOBOTNICA_PORT:-}" \\',
            `  "\${HOBOTNICA_NODE_BIN:-}" "\${HOBOTNICA_BIN:-}" "$*" > ${JSON.stringify(desktopLog)}`,
          ].join("\n"),
          { encoding: "utf8", mode: 0o755 },
        );
        NodeFS.writeFileSync(
          stubBrowser,
          `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(browserLog)}\n`,
          { encoding: "utf8", mode: 0o755 },
        );

        const hostEnv = yield* HostProcess.Environment;
        const installEnv: NodeJS.ProcessEnv = {
          HOME: tempHome,
          PATH: `${nodeBinDir}:${hostEnv.PATH ?? "/usr/bin:/bin"}`,
          HOBOTNICA_BIN: stubBin,
          HOBOTNICA_DESKTOP_BIN: stubDesktop,
          HOBOTNICA_FOCUS_PEER_BIN: stubPeer,
          HOBOTNICA_HOME: customDataHome,
        };

        const installed = runScript(INSTALL_SCRIPT, ["--no-enable", "--port", "3915"], installEnv);
        expect(installed.status, installed.stderr).toBe(0);
        expect(installed.stderr).toContain(
          "Install libayatana-appindicator or libappindicator-gtk3",
        );

        const desktopEntryPath = NodePath.join(
          tempHome,
          ".local",
          "share",
          "applications",
          "hobotnica.desktop",
        );
        const openBinPath = NodePath.join(tempHome, ".local", "bin", "hobotnica-open");
        expect(NodeFS.readFileSync(preflightLog, "utf8").trim().split("\n")).toEqual([
          "ldconfig -p",
          `update-desktop-database ${NodePath.dirname(desktopEntryPath)}`,
          "xdg-mime default hobotnica.desktop x-scheme-handler/hobotnica",
        ]);
        const installedDesktopBin = NodePath.join(tempHome, ".local", "bin", "hobotnica-desktop");

        expect(NodeFS.existsSync(installedDesktopBin)).toBe(true);
        const installedPeer = NodePath.join(tempHome, ".local", "bin", "hobotnica-focus-peer");
        expect(NodeFS.readFileSync(installedPeer, "utf8")).toBe(
          NodeFS.readFileSync(stubPeer, "utf8"),
        );
        expect(NodeFS.statSync(installedPeer).mode & 0o111).toBeGreaterThan(0);
        expect(NodeFS.statSync(installedDesktopBin).mode & 0o111).toBeGreaterThan(0);
        const desktopEntryText = NodeFS.readFileSync(desktopEntryPath, "utf8");
        expect(desktopEntryText).toContain("StartupWMClass=hobotnica-desktop");

        const desktopCheck = NodeChildProcess.spawnSync(
          "desktop-file-validate",
          [desktopEntryPath],
          { encoding: "utf8" },
        );
        if (desktopCheck.error === undefined) {
          expect(desktopCheck.status, desktopCheck.stderr).toBe(0);
        }

        // Default auto mode launches installed hobotnica-desktop with exported server metadata.
        const autoLaunch = NodeChildProcess.spawnSync(
          openBinPath,
          ["--thread", "delegated:seat%3A1", "--flag"],
          {
            cwd: tempHome,
            env: { HOME: tempHome, PATH: "/usr/bin:/bin" },
            encoding: "utf8",
          },
        );
        expect(autoLaunch.status, autoLaunch.stderr).toBe(0);
        const launchOut = NodeFS.readFileSync(desktopLog, "utf8");
        expect(launchOut).toContain(`HOME=${customDataHome}`);
        expect(launchOut).toContain("HOST=127.0.0.1");
        expect(launchOut).toContain("PORT=3915");
        // The desktop resolves thread targets natively, so the launcher no longer forwards Node.
        expect(launchOut).toContain("NODE=\n");
        expect(launchOut).toContain("BIN=\n");
        expect(launchOut).toContain("ARGS=--thread delegated:seat%3A1 --flag");

        const threadId = `thread:delegated-task:command%3Amcp%3A${"d".repeat(150)}%3Aseat+🦑`;
        const desktopEntry = (args: string[]) =>
          NodeChildProcess.spawnSync(openBinPath, ["--desktop-entry", ...args], {
            cwd: tempHome,
            env: { HOME: tempHome, PATH: "/usr/bin:/bin" },
            encoding: "utf8",
          });
        const emptyEntry = desktopEntry([]);
        expect(emptyEntry.status, emptyEntry.stderr).toBe(0);
        expect(NodeFS.readFileSync(desktopLog, "utf8")).toContain("ARGS=\n");
        const deepLinkUri = `hobotnica://thread/${encodeURIComponent(threadId)}`;
        const deepLink = desktopEntry([deepLinkUri]);
        expect(deepLink.status, deepLink.stderr).toBe(0);
        const launchedThread = NodeFS.readFileSync(desktopLog, "utf8");
        // hobotnica-desktop decodes and validates the URI itself (see its Rust tests).
        expect(launchedThread).toContain(`ARGS=--desktop-entry ${deepLinkUri}\n`);
        for (const args of [
          ["https://example.test/thread/a"],
          ["hobotnica://thread/a", "--needs-you"],
        ]) {
          const malformed = desktopEntry(args);
          expect(malformed.status, args.join(" ")).toBe(1);
          expect(malformed.stderr).toContain("invalid Hobotnica thread URI");
        }
        expect(NodeFS.readFileSync(desktopLog, "utf8")).toBe(launchedThread);
        for (const [args, forwarded] of [
          [["--needs-you"], "--needs-you"],
          [["--needs-you", "--thread", "demo"], "--thread demo"],
        ] as const) {
          const launched = NodeChildProcess.spawnSync(openBinPath, args, {
            cwd: tempHome,
            env: { HOME: tempHome, PATH: "/usr/bin:/bin" },
            encoding: "utf8",
          });
          expect(launched.status, launched.stderr).toBe(0);
          expect(NodeFS.readFileSync(desktopLog, "utf8")).toContain(`ARGS=${forwarded}\n`);
        }

        // Explicit HOBOTNICA_LAUNCHER=chrome bypasses desktop shell and launches browser fallback.
        const chromeLaunch = NodeChildProcess.spawnSync(openBinPath, [], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            HOBOTNICA_LAUNCHER: "chrome",
            HOBOTNICA_BROWSER_EXECUTABLE: stubBrowser,
          },
          encoding: "utf8",
        });
        expect(chromeLaunch.status, chromeLaunch.stderr).toBe(0);
        expect(NodeFS.readFileSync(browserLog, "utf8")).toContain("--app=http://127.0.0.1:3915");

        // Invalid launcher value fails non-zero.
        const invalidLauncher = NodeChildProcess.spawnSync(openBinPath, [], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            HOBOTNICA_LAUNCHER: "bogus",
          },
          encoding: "utf8",
        });
        expect(invalidLauncher.status).not.toBe(0);

        // Explicit HOBOTNICA_LAUNCHER=desktop fails non-zero when desktop binary is missing.
        NodeFS.rmSync(installedDesktopBin);
        const missingDesktop = NodeChildProcess.spawnSync(openBinPath, [], {
          cwd: tempHome,
          env: {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            HOBOTNICA_LAUNCHER: "desktop",
          },
          encoding: "utf8",
        });
        expect(missingDesktop.status).not.toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discovers agy, avoids pinning XDG glm-acp-agent hash dirs into unit PATH, warns on missing Z_AI_API_KEY, and prints Lua dofile hint for Hyprland >= 0.57",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-pkg-diag-" });
        const tempHome = NodePath.join(tempRoot, "home");
        const agyDir = NodePath.join(tempRoot, "agy-bin");
        const legacyAntigravityDir = NodePath.join(tempRoot, "legacy-antigravity-bin");
        const stubToolDir = NodePath.join(tempRoot, "stub-tools");
        const xdgDataHome = NodePath.join(tempRoot, "xdg-data");
        const glmOlderHashDir = NodePath.join(xdgDataHome, "glm-acp-agent", "zzzz999");
        const glmNewerHashDir = NodePath.join(xdgDataHome, "glm-acp-agent", "0000111");
        const glmOlderBin = NodePath.join(glmOlderHashDir, "glm-acp-agent");
        const glmNewerBin = NodePath.join(glmNewerHashDir, "glm-acp-agent");
        const stubBin = NodePath.join(tempRoot, "stub-bin.mjs");

        NodeFS.mkdirSync(tempHome, { recursive: true });
        NodeFS.mkdirSync(agyDir, { recursive: true });
        NodeFS.mkdirSync(legacyAntigravityDir, { recursive: true });
        NodeFS.mkdirSync(stubToolDir, { recursive: true });
        NodeFS.mkdirSync(glmOlderHashDir, { recursive: true });
        NodeFS.mkdirSync(glmNewerHashDir, { recursive: true });
        NodeFS.writeFileSync(stubBin, "#!/usr/bin/env node\n", "utf8");
        NodeFS.symlinkSync(process.execPath, NodePath.join(stubToolDir, "node"));

        const writeStub = (filePath: string, body: string) => {
          NodeFS.writeFileSync(filePath, `#!/usr/bin/env bash\n${body}\n`, {
            encoding: "utf8",
            mode: 0o755,
          });
        };

        const voiceDir = NodePath.join(tempRoot, "voice-bin");
        NodeFS.mkdirSync(voiceDir);
        writeStub(NodePath.join(voiceDir, "pw-record"), "exit 1");
        writeStub(NodePath.join(agyDir, "agy"), "exit 0");
        writeStub(NodePath.join(legacyAntigravityDir, "antigravity"), "exit 0");
        writeStub(glmOlderBin, "exit 0");
        writeStub(glmNewerBin, "exit 0");

        const stubSystemctl = NodePath.join(stubToolDir, "systemctl");
        const stubHyprctl = NodePath.join(stubToolDir, "hyprctl");
        writeStub(
          stubSystemctl,
          'if [[ "$1" == "--user" && "$2" == "show-environment" ]]; then printf "%s\\n" "${TEST_SD_ENV:-PATH=/usr/bin}"; exit 0; fi\nexit 0',
        );
        writeStub(
          stubHyprctl,
          'if [[ "$1" == "version" ]]; then printf "%s\\n" "${TEST_HYPR_VER:-Hyprland 0.57.2 built from branch v0.57.2}"; exit 0; fi\nexit 0',
        );

        const baseEnv: NodeJS.ProcessEnv = {
          HOME: tempHome,
          XDG_DATA_HOME: xdgDataHome,
          HOBOTNICA_BIN: stubBin,
          // Include glmOlderHashDir in caller PATH to prove the installer still refuses to pin XDG hash dirs into unit PATH.
          PATH: `${stubToolDir}:${voiceDir}:${agyDir}:${legacyAntigravityDir}:${glmOlderHashDir}:/usr/bin:/bin`,
        };

        // 1. agy in unit PATH; XDG glm-acp-agent hash dirs NOT pinned into unit PATH; missing Z_AI_API_KEY warns without failing; Hyprland 0.57 prints dofile hint.
        const resLua = runScript(INSTALL_SCRIPT, ["--dry-run"], {
          ...baseEnv,
          TEST_SD_ENV: "PATH=/usr/bin",
          TEST_HYPR_VER: "Hyprland 0.57.2 built from branch v0.57.2",
        });
        expect(resLua.status, resLua.stderr).toBe(0);
        const unitPathLine = resLua.stdout
          .split("\n")
          .find((line) => line.startsWith('Environment="PATH='));
        expect(unitPathLine).toBeDefined();
        expect(unitPathLine).toContain(voiceDir);
        expect(resLua.stdout).toContain(
          "After=network-online.target graphical-session.target pipewire.service",
        );
        expect(resLua.stderr).toContain("PIPEWIRE_RUNTIME_DIR or PIPEWIRE_REMOTE");
        expect(unitPathLine).toContain(agyDir);
        expect(unitPathLine).not.toContain(legacyAntigravityDir);
        expect(unitPathLine).not.toContain(glmOlderHashDir);
        expect(unitPathLine).not.toContain(glmNewerHashDir);
        expect(unitPathLine).not.toContain("glm-acp-agent");
        expect(resLua.stdout).not.toContain(glmNewerBin);
        expect(resLua.stderr).toMatch(/Z_AI_API_KEY|ZAI_API_KEY/);
        expect(resLua.stdout).toContain(`dofile("${HYPRLAND_RULES}")`);

        // 2. Z_AI_API_KEY set -> no warning; Hyprland 0.56 without hyprland.lua -> no dofile hint.
        const resLegacy = runScript(INSTALL_SCRIPT, ["--dry-run"], {
          ...baseEnv,
          TEST_SD_ENV:
            "Z_AI_API_KEY=test-key-value\nPIPEWIRE_RUNTIME_DIR=/run/user/123\nPIPEWIRE_REMOTE=pipewire-0",
          TEST_HYPR_VER: "Hyprland 0.56.9 built from branch v0.56.9",
        });
        expect(resLegacy.status, resLegacy.stderr).toBe(0);
        expect(resLegacy.stderr).not.toContain("PIPEWIRE_RUNTIME_DIR");
        expect(resLegacy.stderr).not.toMatch(/Z_AI_API_KEY|ZAI_API_KEY/);
        expect(resLegacy.stdout).not.toContain("dofile(");

        // 3. ZAI_API_KEY alias also suppresses warning; existing hyprland.lua triggers dofile hint without modifying file.
        const hyprDir = NodePath.join(tempHome, ".config", "hypr");
        const hyprLuaPath = NodePath.join(hyprDir, "hyprland.lua");
        NodeFS.mkdirSync(hyprDir, { recursive: true });
        NodeFS.writeFileSync(hyprLuaPath, "-- user hyprland config\n", "utf8");
        const resLuaFile = runScript(INSTALL_SCRIPT, ["--dry-run"], {
          ...baseEnv,
          TEST_SD_ENV: "ZAI_API_KEY=alias-key",
          TEST_HYPR_VER: "Hyprland 0.56.0 built from branch v0.56.0",
        });
        expect(resLuaFile.status, resLuaFile.stderr).toBe(0);
        expect(resLuaFile.stderr).not.toMatch(/Z_AI_API_KEY|ZAI_API_KEY/);
        expect(resLuaFile.stdout).toContain(`dofile("${HYPRLAND_RULES}")`);
        expect(NodeFS.readFileSync(hyprLuaPath, "utf8")).toBe("-- user hyprland config\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "leaves zero placeholders with minimal PATH=/usr/bin:/bin and validates Lua Hyprland rules and port/newline guards",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-pkg-edge-" });
        const stubBin = NodePath.join(tempHome, "stub-bin.mjs");
        NodeFS.writeFileSync(stubBin, "#!/usr/bin/env node\n", "utf8");

        const hostEnv = yield* HostProcess.Environment;
        const hasUsrBinNode = NodeFS.existsSync("/usr/bin/node");
        if (hasUsrBinNode) {
          const minimalPathDryRun = runScript(INSTALL_SCRIPT, ["--dry-run"], {
            HOME: tempHome,
            PATH: "/usr/bin:/bin",
            HOBOTNICA_BIN: stubBin,
          });
          expect(minimalPathDryRun.status, minimalPathDryRun.stderr).toBe(0);
          expect(minimalPathDryRun.stdout).toContain(
            'Environment="PATH=/usr/local/bin:/usr/bin:/bin"',
          );
          expect(minimalPathDryRun.stdout).not.toMatch(/@[A-Z_]+@/);
        }

        const baseEnv: NodeJS.ProcessEnv = {
          HOME: tempHome,
          PATH: hostEnv.PATH ?? "/usr/bin:/bin",
          HOBOTNICA_BIN: stubBin,
        };

        // Leading-zero octal-like port "08", zero, and out-of-range ports must fail non-zero.
        for (const badPort of ["08", "0", "65536", "abc"]) {
          const res = runScript(INSTALL_SCRIPT, ["--dry-run", "--port", badPort], baseEnv);
          expect(res.status, `expected --port ${badPort} to fail`).not.toBe(0);
        }

        // Newline-containing HOBOTNICA_HOME must be rejected non-zero.
        const newlineHome = runScript(INSTALL_SCRIPT, ["--dry-run"], {
          ...baseEnv,
          HOBOTNICA_HOME: `${tempHome}/good\nExecStart=/bin/evil`,
        });
        expect(newlineHome.status).not.toBe(0);
        expect(newlineHome.stderr).toMatch(/newlines|control characters/i);

        // Hyprland >= 0.57 Lua window rules use hl.window_rule without minsize or windowrulev2.
        const rulesText = NodeFS.readFileSync(HYPRLAND_RULES, "utf8");
        expect(rulesText).not.toContain("windowrulev2");
        expect(rulesText).not.toContain("minsize");
        const luaClassPatterns = Array.from(
          rulesText.matchAll(
            /^hl\.window_rule\(\{\s*match\s*=\s*\{\s*class\s*=\s*"([^"]+)"\s*\},\s*float\s*=\s*false\s*\}\)$/gm,
          ),
        ).map((m) => new RegExp(`^(?:${m[1]!.replace(/\\\\/g, "\\")})$`));
        expect(luaClassPatterns.length).toBe(2);

        const hobotnicaRule = luaClassPatterns[0]!;
        const localhostRule = luaClassPatterns[1]!;
        expect(hobotnicaRule.test("hobotnica-desktop")).toBe(true);
        expect(hobotnicaRule.test("hobotnica-desktop-other")).toBe(false);
        expect(hobotnicaRule.test("chrome-127.0.0.1__-Hobotnica")).toBe(true);
        expect(hobotnicaRule.test("Hobotnica")).toBe(true);
        expect(hobotnicaRule.test("chrome-127X0X0X1__-Hobotnica")).toBe(false);
        expect(hobotnicaRule.test("chrome-127.0.0.1__-Default")).toBe(false);
        expect(localhostRule.test("chrome-localhost__-Default")).toBe(true);
        expect(localhostRule.test("chrome-127.0.0.1__-Hobotnica")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses HOBOTNICA_HOME inside ~/.t3 (direct, nested, or symlink) in both installer and launcher",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-pkg-reject-" });
        const syntheticT3 = NodePath.join(tempHome, ".t3");
        NodeFS.mkdirSync(syntheticT3, { recursive: true });
        const symlinkToT3 = NodePath.join(tempHome, "sneaky-home");
        NodeFS.symlinkSync(syntheticT3, symlinkToT3);

        const distBin = NodePath.join(REPO_ROOT, "apps", "server", "dist", "bin.mjs");
        const stubBin = NodePath.join(tempHome, "stub-bin.mjs");
        if (!NodeFS.existsSync(distBin)) {
          NodeFS.writeFileSync(stubBin, "#!/usr/bin/env node\n", "utf8");
        }
        const nodeDir = NodePath.dirname(yield* HostProcess.ExecutablePath);
        const sharedEnv: NodeJS.ProcessEnv = {
          HOME: tempHome,
          PATH: `${nodeDir}:/usr/bin:/bin`,
          ...(NodeFS.existsSync(distBin) ? {} : { HOBOTNICA_BIN: stubBin }),
        };

        for (const forbiddenHome of [
          syntheticT3,
          NodePath.join(syntheticT3, "userdata"),
          symlinkToT3,
          "~/sneaky-home",
        ]) {
          const installAttempt = runScript(INSTALL_SCRIPT, ["--dry-run"], {
            ...sharedEnv,
            HOBOTNICA_HOME: forbiddenHome,
          });
          expect(installAttempt.status).not.toBe(0);
          expect(installAttempt.stderr).toMatch(/refusing HOBOTNICA_HOME/i);

          const openAttempt = runScript(OPEN_SCRIPT, [], {
            ...sharedEnv,
            HOBOTNICA_HOME: forbiddenHome,
          });
          expect(openAttempt.status).not.toBe(0);
          expect(openAttempt.stderr).toMatch(/refusing HOBOTNICA_HOME/i);

          const cliAttempt = runScript(CLI_SCRIPT, ["update", "stage"], {
            ...sharedEnv,
            HOBOTNICA_HOME: forbiddenHome,
          });
          expect(cliAttempt.status).not.toBe(0);
          expect(cliAttempt.stderr).toMatch(/refusing HOBOTNICA_HOME/i);
        }

        const forbiddenDesktopBinAttempt = runScript(INSTALL_SCRIPT, ["--dry-run"], {
          ...sharedEnv,
          HOBOTNICA_DESKTOP_BIN: NodePath.join(syntheticT3, "hobotnica-desktop"),
        });
        expect(forbiddenDesktopBinAttempt.status).not.toBe(0);
        expect(forbiddenDesktopBinAttempt.stderr).toMatch(/refusing HOBOTNICA_DESKTOP_BIN/i);

        for (const [envName, forbiddenTarget] of [
          ["XDG_CONFIG_HOME", NodePath.join(syntheticT3, "config")],
          ["XDG_CONFIG_HOME", symlinkToT3],
          ["XDG_DATA_HOME", NodePath.join(syntheticT3, "share")],
          ["XDG_DATA_HOME", symlinkToT3],
        ] as const) {
          const xdgAttempt = runScript(INSTALL_SCRIPT, ["--dry-run"], {
            ...sharedEnv,
            [envName]: forbiddenTarget,
          });
          expect(xdgAttempt.status).not.toBe(0);
          expect(xdgAttempt.stderr).toMatch(new RegExp(`refusing ${envName}`, "i"));
        }

        const configHome = NodePath.join(tempHome, "config");
        NodeFS.mkdirSync(configHome);
        for (const filename of ["mimeapps.list", "mimeapps.list.new"]) {
          const target = NodePath.join(syntheticT3, filename);
          const link = NodePath.join(configHome, filename);
          NodeFS.symlinkSync(target, link);
          const mimeAttempt = runScript(INSTALL_SCRIPT, ["--no-enable"], {
            ...sharedEnv,
            XDG_CONFIG_HOME: configHome,
          });
          expect(mimeAttempt.status).toBe(1);
          expect(mimeAttempt.stderr).toContain("refusing MIME_APPS");
          expect(NodeFS.existsSync(target)).toBe(false);
          NodeFS.unlinkSync(link);
        }

        const customPortChrome = runScript(INSTALL_SCRIPT, ["--dry-run", "--port", "4873"], {
          ...sharedEnv,
          HOBOTNICA_DESKTOP_BIN: NodePath.join(tempHome, "missing-desktop-bin"),
        });
        expect(customPortChrome.status, customPortChrome.stderr).toBe(0);
        expect(customPortChrome.stdout).toContain("StartupWMClass=chrome-127.0.0.1__-Hobotnica");
        expect(customPortChrome.stdout).toContain(
          `Target CLI:      ${NodePath.join(tempHome, ".local/bin/hobotnica")}`,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("validates the Chrome profile against both homes before minting or launching", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = NodePath.join(root, "override");
      const stock = NodePath.join(root, "account", ".t3");
      const data = NodePath.join(root, "data");
      for (const directory of [home, stock, data])
        yield* fs.makeDirectory(directory, { recursive: true });
      const sentinel = NodePath.join(stock, "sentinel");
      const missing = NodePath.join(stock, "missing");
      yield* fs.writeFileString(sentinel, "protected\n");
      const browser = NodePath.join(root, "browser");
      const log = NodePath.join(root, "browser-args");
      const nonceLog = NodePath.join(root, "nonce");
      const cli = NodePath.join(root, "stub.mjs");
      const getent = NodePath.join(root, "getent");
      const id = NodePath.join(root, "id");
      yield* fs.writeFileString(browser, '#!/bin/bash\nprintf \'%s\\n\' "$@" > "$BROWSER_LOG"\n');
      yield* fs.writeFileString(
        getent,
        '#!/bin/bash\n[[ -n "$ACCOUNT_HOME" ]] || exit 2\nprintf \'test:x:1000:1000::%s:/bin/bash\\n\' "$ACCOUNT_HOME"\n',
      );
      yield* fs.writeFileString(
        cli,
        "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.NONCE_LOG, 'minted');\n",
      );
      yield* fs.chmod(browser, 0o755);
      yield* fs.chmod(getent, 0o755);
      const hostEnv = yield* HostProcess.Environment;
      const env = {
        HOME: home,
        PATH: `${root}:${hostEnv.PATH ?? "/usr/bin:/bin"}`,
        ACCOUNT_HOME: NodePath.dirname(stock),
        BROWSER_LOG: log,
        NONCE_LOG: nonceLog,
        HOBOTNICA_BROWSER_EXECUTABLE: browser,
        HOBOTNICA_BIN: cli,
        HOBOTNICA_NODE_BIN: process.execPath,
        HOBOTNICA_LAUNCHER: "chrome",
      };
      const launch = (dataHome: string, args: ReadonlyArray<string> = []) =>
        runScript(OPEN_SCRIPT, args, { ...env, HOBOTNICA_HOME: dataHome });
      expect(launch(NodePath.join(stock, "other")).stderr).toMatch(/refusing HOBOTNICA_HOME/i);
      const stockAlias = NodePath.join(home, "alias");
      yield* fs.symlink(stock, stockAlias);
      for (const HOBOTNICA_HOME of [stock, stockAlias]) {
        const refused = runScript(CLI_SCRIPT, [], { ...env, HOBOTNICA_HOME });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("refusing HOBOTNICA_HOME");
      }
      for (const command of ["bash", "id", "cut"]) {
        yield* fs.symlink(`/usr/bin/${command}`, NodePath.join(root, command));
      }
      const noTools = runScript(CLI_SCRIPT, [], { ...env, HOBOTNICA_HOME: data, PATH: root });
      expect(noTools.status).toBe(1);
      expect(noTools.stderr).toContain("without realpath or python3");
      yield* fs.remove(id);
      const profile = NodePath.join(data, "chrome-profile");
      for (const target of [stock, missing, home]) {
        yield* fs.symlink(target, profile);
        const refused = launch(data);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toMatch(/refusing.*chrome-profile/i);
        yield* fs.remove(profile);
      }
      for (const option of ["--user-data-dir", "--profile-directory"]) {
        for (const arg of [option, `${option}=${stock}`, `${option.slice(1)}=${stock}`]) {
          const refused = launch(data, [arg]);
          expect(refused.status).toBe(1);
          expect(refused.stderr).toContain("refusing Chromium profile override");
        }
      }
      yield* fs.writeFileString(id, "#!/bin/bash\nprintf '999999999999999\\n'\n");
      yield* fs.chmod(id, 0o755);
      const noAccount = runScript(OPEN_SCRIPT, [], {
        ...env,
        ACCOUNT_HOME: "",
        HOBOTNICA_HOME: data,
      });
      yield* fs.remove(id);
      expect(noAccount.status).toBe(1);
      expect(noAccount.stderr).toContain("cannot resolve the OS account home");
      expect(yield* fs.exists(profile)).toBe(false);
      expect(yield* fs.exists(log)).toBe(false);
      expect(yield* fs.exists(nonceLog)).toBe(false);
      expect(yield* fs.exists(missing)).toBe(false);
      expect(yield* fs.readFileString(sentinel)).toBe("protected\n");

      const alias = NodePath.join(root, "alias");
      yield* fs.symlink(data, alias);
      const allowed = launch(alias);
      expect(allowed.status, allowed.stderr).toBe(0);
      expect((yield* fs.readFileString(log)).split("\n")).toContain(`--user-data-dir=${profile}`);
      expect(yield* fs.exists(nonceLog)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "installs ~/.local/bin/hobotnica wrapper forwarding arguments and HOBOTNICA_HOME safely",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-cli-wrap-" });
        const tempHome = NodePath.join(tempRoot, "user home");
        const customHome = NodePath.join(tempHome, "custom home", "hobotnica");
        const mockBin = NodePath.join(tempRoot, "mock bin.mjs");
        NodeFS.mkdirSync(tempHome, { recursive: true });
        NodeFS.mkdirSync(customHome, { recursive: true });
        NodeFS.writeFileSync(
          mockBin,
          "console.log(JSON.stringify({ home: process.env.HOBOTNICA_HOME, args: process.argv.slice(2) }));\n",
          "utf8",
        );

        const nodeDir = NodePath.dirname(yield* HostProcess.ExecutablePath);
        const installResult = runScript(INSTALL_SCRIPT, ["--no-enable"], {
          HOME: tempHome,
          PATH: `${nodeDir}:/usr/bin:/bin`,
          HOBOTNICA_HOME: "~/custom home/hobotnica",
          HOBOTNICA_BIN: mockBin,
          HOBOTNICA_DESKTOP_BIN: NodePath.join(tempRoot, "missing-desktop"),
        });
        expect(installResult.status, installResult.stderr).toBe(0);

        const installedCli = NodePath.join(tempHome, ".local", "bin", "hobotnica");
        expect(NodeFS.existsSync(installedCli)).toBe(true);
        expect(NodeFS.statSync(installedCli).mode & 0o111).toBeGreaterThan(0);

        const runCli = NodeChildProcess.spawnSync(
          installedCli,
          ["update", "stage", "--from", "HEAD"],
          {
            env: { HOME: tempHome, PATH: "/usr/bin:/bin" },
            encoding: "utf8",
          },
        );
        expect(runCli.status, runCli.stderr).toBe(0);
        expect(JSON.parse(runCli.stdout.trim())).toEqual({
          home: customHome,
          args: ["update", "stage", "--from", "HEAD"],
        });

        const mockDesktop = NodePath.join(tempRoot, "desktop");
        NodeFS.writeFileSync(mockDesktop, '#!/bin/sh\necho "$HOBOTNICA_HOME"\n', { mode: 0o755 });
        const override = {
          HOME: tempHome,
          PATH: "/usr/bin:/bin",
          HOBOTNICA_HOME: "~/override home",
          HOBOTNICA_DESKTOP_BIN: mockDesktop,
        };
        const expected = NodePath.join(tempHome, "override home");
        const cli = runScript(installedCli, [], override);
        expect(cli.status, cli.stderr).toBe(0);
        expect(JSON.parse(cli.stdout).home).toBe(expected);
        const desktop = runScript(
          NodePath.join(tempHome, ".local/bin/hobotnica-open"),
          [],
          override,
        );
        expect(desktop.status, desktop.stderr).toBe(0);
        expect(desktop.stdout.trim()).toBe(expected);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
