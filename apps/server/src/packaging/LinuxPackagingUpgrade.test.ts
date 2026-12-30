import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

it("preserves local edits during upgrades and reloads only the matching active service from outside Hobotnica", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-upgrade-"));
  try {
    const repo = NodePath.resolve(import.meta.dirname, "../../../..");
    const dataHome = NodePath.join(home, "xdg-data");
    const service = NodePath.join(home, ".config/systemd/user/hobotnica.service");
    const desktop = NodePath.join(dataHome, "applications/hobotnica.desktop");
    const icon = NodePath.join(dataHome, "icons/hicolor/scalable/apps/hobotnica.svg");
    const iconPng = NodePath.join(dataHome, "icons/hicolor/128x128/apps/hobotnica.png");
    const iconSource = NodePath.join(repo, "apps/desktop/icons/128x128.png");
    const iconTheme = NodePath.join(dataHome, "icons/hicolor");
    const cacheCalls = NodePath.join(home, "icon-cache.log");
    const nodeBin = NodePath.join(home, ".volta/bin");
    const calls = NodePath.join(home, "systemctl.log");
    const serverBin = NodePath.join(home, "fixture.mjs");
    NodeFS.mkdirSync(nodeBin, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(home, ".local/bin"), { recursive: true });
    NodeFS.writeFileSync(serverBin, "");
    NodeFS.writeFileSync(
      NodePath.join(nodeBin, "gtk-update-icon-cache"),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/icon-cache.log"\nexit 1\n',
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(nodeBin, "node"),
      "#!/bin/sh\nprintf 'v26.13.1-rc.1+fixture\\n'\n",
      {
        mode: 0o755,
      },
    );
    NodeFS.writeFileSync(
      NodePath.join(nodeBin, "systemctl"),
      `#!/bin/bash
printf '%s\n' "$*" >> "$HOME/systemctl.log"
case "$2" in
  show) printf '%s\n' "$FIXTURE_FRAGMENT_PATH" ;;
  show-environment)
    if [[ "$FIXTURE_SYSTEMD_ENV_FAIL" == 1 ]]; then exit 1; fi
    printf 'ZAI_API_KEY=fixture\n'
    ;;
esac
`,
      { mode: 0o755 },
    );
    NodeFS.mkdirSync(NodePath.dirname(desktop), { recursive: true });
    NodeFS.writeFileSync(desktop, "locally customized\n", { mode: 0o600 });
    const installFrom =
      (source: string) =>
      (env: Record<string, string> = {}, ...args: string[]) =>
        NodeChildProcess.spawnSync(
          "bash",
          [NodePath.join(source, "packaging/linux/install-user-service.sh"), ...args],
          {
            encoding: "utf8",
            env: {
              HOME: home,
              PATH: `${nodeBin}:/usr/bin:/bin`,
              XDG_DATA_HOME: dataHome,
              XDG_CURRENT_DESKTOP: "KDE",
              HOBOTNICA_BIN: serverBin,
              HOBOTNICA_DESKTOP_BIN: NodePath.join(home, "unbuilt-shell"),
              FIXTURE_FRAGMENT_PATH: NodePath.dirname(service) + "/./hobotnica.service",
              ...env,
            },
          },
        );
    const install = installFrom(repo);

    const preview = install({}, "--dry-run");
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain(iconPng);
    expect(NodeFS.existsSync(NodePath.dirname(iconPng))).toBe(false);
    expect(NodeFS.existsSync(cacheCalls)).toBe(false);
    expect(NodeFS.readFileSync(calls, "utf8")).toBe("--user show-environment\n");
    NodeFS.writeFileSync(calls, "");

    const upgrade = install();
    expect(upgrade.status, upgrade.stderr).toBe(0);
    expect(upgrade.stderr).toContain("version-manager Node path");
    expect(upgrade.stderr).not.toContain("HYPRLAND_INSTANCE_SIGNATURE");
    expect(NodeFS.readFileSync(desktop, "utf8")).toContain("Icon=hobotnica");
    expect(NodeFS.readFileSync(`${desktop}.bak`, "utf8")).toBe("locally customized\n");
    expect(NodeFS.readFileSync(icon)).toEqual(
      NodeFS.readFileSync(NodePath.join(repo, "apps/cockpit/public/favicon.svg")),
    );
    expect(upgrade.stdout).toContain(iconPng);
    expect(NodeFS.readFileSync(iconPng)).toEqual(NodeFS.readFileSync(iconSource));
    expect(NodeFS.statSync(iconPng).mode & 0o777).toBe(0o644);
    expect(NodeFS.existsSync(cacheCalls)).toBe(false);
    expect(NodeFS.readFileSync(calls, "utf8")).toBe(
      "--user is-active --quiet hobotnica.service\n--user show -p FragmentPath --value hobotnica.service\n--user daemon-reload\n--user restart hobotnica.service\n--user show-environment\n",
    );

    const stagedHome = NodePath.join(home, "local-staged-home");
    const releaseRoot = NodePath.join(stagedHome, "releases");
    const sha = "a".repeat(40);
    const stagedBin = NodePath.join(releaseRoot, sha, "dist/bin.mjs");
    NodeFS.mkdirSync(NodePath.dirname(stagedBin), { recursive: true });
    NodeFS.writeFileSync(stagedBin, "");
    const stagedIcon = NodePath.join(NodePath.dirname(stagedBin), "client/hobotnica-128.png");
    NodeFS.mkdirSync(NodePath.dirname(stagedIcon));
    NodeFS.copyFileSync(iconSource, stagedIcon);
    NodeFS.symlinkSync(sha, NodePath.join(releaseRoot, "current"));
    const nodePath = NodePath.join(nodeBin, "node");
    const realNodePath = NodePath.join(nodeBin, "real-node");
    NodeFS.renameSync(nodePath, realNodePath);
    NodeFS.writeFileSync(
      nodePath,
      `#!/bin/sh
if [ "$1" = "-p" ]; then printf '%s\n' '${realNodePath}'; else exec '${realNodePath}' "$@"; fi
`,
      { mode: 0o755 },
    );
    const stagedInstaller = NodePath.join(home, "staged-installer");
    const stagedInstallerPublic = NodePath.join(stagedInstaller, "apps/cockpit/public");
    NodeFS.mkdirSync(stagedInstallerPublic, { recursive: true });
    NodeFS.copyFileSync(icon, NodePath.join(stagedInstallerPublic, "favicon.svg"));
    NodeFS.mkdirSync(NodePath.join(stagedInstaller, "packaging"));
    NodeFS.cpSync(
      NodePath.join(repo, "packaging/linux"),
      NodePath.join(stagedInstaller, "packaging/linux"),
      { recursive: true },
    );
    const stagedConfig = NodePath.join(stagedHome, "config");
    const staged = installFrom(stagedInstaller)(
      { HOBOTNICA_HOME: stagedHome, XDG_CONFIG_HOME: stagedConfig, XDG_DATA_HOME: stagedHome },
      "--staged",
      "--no-enable",
    );
    expect(staged.status, staged.stderr).toBe(0);
    expect(
      NodeFS.readFileSync(NodePath.join(stagedHome, "icons/hicolor/128x128/apps/hobotnica.png")),
    ).toEqual(NodeFS.readFileSync(stagedIcon));
    const stagedUnit = NodeFS.readFileSync(
      NodePath.join(stagedConfig, "systemd/user/hobotnica.service"),
      "utf8",
    );
    const stagedLauncher = NodeFS.readFileSync(
      NodePath.join(home, ".local/bin/hobotnica-open"),
      "utf8",
    );
    const stagedCli = NodeFS.readFileSync(NodePath.join(home, ".local/bin/hobotnica"), "utf8");
    expect(stagedUnit).toContain(`WorkingDirectory=${releaseRoot}/current`);
    expect(stagedUnit).toContain(
      `ExecStart="${realNodePath}" "${releaseRoot}/current/dist/bin.mjs"`,
    );
    expect(stagedLauncher).toContain(
      `_default_hobotnica_bin='${releaseRoot}/current/dist/bin.mjs'`,
    );
    expect(stagedCli).toContain(`_default_hobotnica_bin='${releaseRoot}/current/dist/bin.mjs'`);
    expect(stagedCli).toContain(`_default_node_bin='${realNodePath}'`);
    expect(stagedUnit).toContain("update check-handoff");
    expect(stagedUnit).toContain("update recover-handoff");
    expect(stagedUnit).toContain("TimeoutStartSec=630s");
    const builtIcon = NodePath.join(stagedInstaller, "apps/server/dist/client/hobotnica-128.png");
    NodeFS.mkdirSync(NodePath.dirname(builtIcon), { recursive: true });
    NodeFS.copyFileSync(iconSource, builtIcon);
    const builtPreview = installFrom(stagedInstaller)({}, "--dry-run");
    expect(builtPreview.status, builtPreview.stderr).toBe(0);
    expect(builtPreview.stdout).toContain(`${iconPng} (from ${builtIcon})`);

    const sentinel = NodePath.join(home, "sentinel");
    NodeFS.linkSync(desktop + ".bak", sentinel);
    NodeFS.unlinkSync(service);
    NodeFS.linkSync(sentinel, service);
    const secondEdit = "second local customization\n";
    NodeFS.writeFileSync(desktop, secondEdit);
    NodeFS.writeFileSync(NodePath.join(iconTheme, "icon-theme.cache"), "");
    const secondUpgrade = install({}, "--no-enable");
    expect(secondUpgrade.status, secondUpgrade.stderr).toBe(0);
    expect(secondUpgrade.stderr).toContain("Warning: could not refresh the Hobotnica icon cache.");
    expect(NodeFS.readFileSync(cacheCalls, "utf8")).toBe(`-q -t -f ${iconTheme}\n`);
    const secondBackup = NodeFS.readdirSync(NodePath.dirname(desktop)).find((name) =>
      name.startsWith("hobotnica.desktop.bak."),
    );
    expect(secondBackup).toBeDefined();
    expect(
      NodeFS.readFileSync(NodePath.join(NodePath.dirname(desktop), secondBackup!), "utf8"),
    ).toBe(secondEdit);
    expect(NodeFS.readFileSync(service + ".bak", "utf8")).toBe("locally customized\n");
    expect(NodeFS.readFileSync(sentinel, "utf8")).toBe("locally customized\n");
    expect(NodeFS.statSync(sentinel).mode & 0o777).toBe(0o600);
    expect(NodeFS.readFileSync(desktop + ".bak", "utf8")).toBe("locally customized\n");
    expect(NodeFS.statSync(desktop + ".bak").ino).toBe(NodeFS.statSync(sentinel).ino);

    NodeFS.writeFileSync(calls, "");
    const manual = install({}, "--no-enable");
    expect(manual.status, manual.stderr).toBe(0);
    expect(manual.stdout).not.toContain("overwriting");
    expect(NodeFS.readFileSync(`${desktop}.bak`, "utf8")).toBe("locally customized\n");
    expect(NodeFS.readFileSync(calls, "utf8")).toBe("--user show-environment\n");

    NodeFS.writeFileSync(calls, "");
    const mismatch = install({ FIXTURE_FRAGMENT_PATH: NodePath.join(home, "other.service") });
    expect(mismatch.status, mismatch.stderr).toBe(0);
    expect(mismatch.stderr).toContain("active hobotnica.service is loaded from a different path");
    expect(NodeFS.readFileSync(calls, "utf8")).not.toMatch(/daemon-reload|restart/);

    NodeFS.writeFileSync(calls, "");
    const insideService = install({
      HOBOTNICA_THREAD_ID: "fixture-thread",
      XDG_CURRENT_DESKTOP: "Hyprland",
    });
    expect(insideService.status, insideService.stderr).toBe(0);
    expect(insideService.stdout).toContain(
      "systemctl --user daemon-reload && systemctl --user restart hobotnica.service",
    );
    expect(insideService.stderr).toContain("HYPRLAND_INSTANCE_SIGNATURE is missing");
    expect(NodeFS.readFileSync(calls, "utf8")).not.toMatch(/daemon-reload|restart/);

    const noManager = install(
      { FIXTURE_SYSTEMD_ENV_FAIL: "1", XDG_CURRENT_DESKTOP: "Hyprland" },
      "--no-enable",
    );
    expect(noManager.status, noManager.stderr).toBe(0);
    expect(noManager.stderr).not.toMatch(/HYPRLAND_INSTANCE_SIGNATURE|Z_AI_API_KEY/);

    const excludedIconTarget = NodePath.join(home, ".t3/fixture.svg");
    NodeFS.mkdirSync(NodePath.dirname(excludedIconTarget));
    NodeFS.writeFileSync(excludedIconTarget, "untouched");
    NodeFS.unlinkSync(stagedIcon);
    NodeFS.symlinkSync(excludedIconTarget, stagedIcon);
    const rejectedPngSource = installFrom(stagedInstaller)(
      { HOBOTNICA_HOME: stagedHome, XDG_CONFIG_HOME: stagedConfig, XDG_DATA_HOME: stagedHome },
      "--staged",
      "--no-enable",
    );
    expect(rejectedPngSource.status).toBe(1);
    expect(rejectedPngSource.stderr).toContain("refusing ICON_PNG_PATH");
    const stagedSvgIcon = NodePath.join(stagedInstallerPublic, "favicon.svg");
    NodeFS.unlinkSync(stagedSvgIcon);
    NodeFS.symlinkSync(excludedIconTarget, stagedSvgIcon);
    const rejectedSvgSource = installFrom(stagedInstaller)(
      { HOBOTNICA_HOME: stagedHome, XDG_CONFIG_HOME: stagedConfig, XDG_DATA_HOME: stagedHome },
      "--staged",
      "--no-enable",
    );
    expect(rejectedSvgSource.status).toBe(1);
    expect(rejectedSvgSource.stderr).toContain("refusing ICON_PATH");
    NodeFS.unlinkSync(icon);
    NodeFS.symlinkSync(excludedIconTarget, icon);
    const rejected = install({}, "--no-enable");
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("refusing TARGET_ICON");
    expect(NodeFS.readFileSync(excludedIconTarget, "utf8")).toBe("untouched");
    NodeFS.unlinkSync(icon);
    NodeFS.unlinkSync(iconPng);
    NodeFS.symlinkSync(excludedIconTarget, iconPng);
    const rejectedPng = install({}, "--no-enable");
    expect(rejectedPng.status).toBe(1);
    expect(rejectedPng.stderr).toContain("refusing TARGET_ICON_PNG");
    expect(NodeFS.readFileSync(excludedIconTarget, "utf8")).toBe("untouched");
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

it("names the commit an install selects and the commit its server bundle was built from", () => {
  const home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-install-sha-")),
  );
  try {
    const repo = NodePath.resolve(import.meta.dirname, "../../../..");
    const tools = NodePath.join(home, "tools");
    NodeFS.mkdirSync(tools);
    // A dry run only resolves node's path, and must not ask a real user manager anything.
    for (const tool of ["systemctl", "node"]) {
      NodeFS.writeFileSync(NodePath.join(tools, tool), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    const installer = NodePath.join(home, "installer");
    for (const file of ["apps/cockpit/public/favicon.svg", "apps/desktop/icons/128x128.png"]) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(installer, file)), { recursive: true });
      NodeFS.copyFileSync(NodePath.join(repo, file), NodePath.join(installer, file));
    }
    NodeFS.cpSync(
      NodePath.join(repo, "packaging/linux"),
      NodePath.join(installer, "packaging/linux"),
      { recursive: true },
    );
    const env = { HOME: home, PATH: `${tools}:/usr/bin:/bin` };
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
        { cwd: installer, encoding: "utf8", env },
      ).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "Installer fixture");
    const head = git("rev-parse", "HEAD");
    const dist = NodePath.join(installer, "apps/server/dist");
    NodeFS.mkdirSync(dist, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dist, "bin.mjs"), "");
    const stamp = (directory: string, commitSha: string) =>
      NodeFS.writeFileSync(
        NodePath.join(directory, "build-info.json"),
        JSON.stringify({ commitSha, artifactId: "fixture", builtAt: "", schemaVersion: 1 }),
      );
    const install = (extra: Record<string, string>, ...args: string[]) =>
      NodeChildProcess.spawnSync(
        "bash",
        [NodePath.join(installer, "packaging/linux/install-user-service.sh"), "--dry-run", ...args],
        { encoding: "utf8", env: { ...env, HOBOTNICA_DESKTOP_BIN: `${home}/unbuilt`, ...extra } },
      );

    const stale = "b".repeat(40);
    stamp(dist, stale);
    const behind = install({});
    expect(behind.status, behind.stderr).toBe(0);
    expect(behind.stdout).toContain(`  Selected: ${head} (checkout ${installer})\n`);
    expect(behind.stdout).toContain(`  Built:    ${stale} (${dist}/bin.mjs)\n`);
    expect(behind.stderr).toContain(
      `Warning: the server bundle was built from ${stale}, but the checkout is at ${head}.`,
    );

    stamp(dist, head);
    const current = install({});
    expect(current.status, current.stderr).toBe(0);
    expect(current.stdout).toContain(`  Built:    ${head} (${dist}/bin.mjs)\n`);
    expect(current.stderr).not.toContain("the server bundle was built from");
    expect(current.stdout).not.toContain("hobotnica update activate");

    const custom = install({ HOBOTNICA_BIN: NodePath.join(dist, "bin.mjs") });
    expect(custom.stdout).toContain("  Selected: custom HOBOTNICA_BIN\n");

    const stagedHome = NodePath.join(home, "staged-home");
    const releases = NodePath.join(stagedHome, "releases");
    const active = "a".repeat(40);
    const waiting = "c".repeat(40);
    const release = NodePath.join(releases, active, "dist");
    NodeFS.mkdirSync(NodePath.join(release, "client"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(release, "bin.mjs"), "");
    NodeFS.copyFileSync(
      NodePath.join(repo, "apps/desktop/icons/128x128.png"),
      NodePath.join(release, "client/hobotnica-128.png"),
    );
    stamp(release, active);
    NodeFS.symlinkSync(active, NodePath.join(releases, "current"));
    NodeFS.symlinkSync(waiting, NodePath.join(releases, "staged"));
    const staged = install({ HOBOTNICA_HOME: stagedHome }, "--staged");
    expect(staged.status, staged.stderr).toBe(0);
    expect(staged.stdout).toContain(`  Selected: ${active} (${releases}/current)\n`);
    expect(staged.stdout).toContain(`  Built:    ${active} (${releases}/current/dist/bin.mjs)\n`);
    expect(staged.stdout).toContain(
      `Release ${waiting} is staged but not active. Run \`hobotnica update activate ${waiting}\` to switch to it.\n`,
    );

    // Staging an unstamped running build stamps it with the checkout HEAD, which may not be what it was built from.
    const baseline = `baseline-${head}-unstamped`;
    const baselineDist = NodePath.join(releases, baseline, "dist");
    NodeFS.cpSync(release, baselineDist, { recursive: true });
    stamp(baselineDist, head);
    NodeFS.unlinkSync(NodePath.join(releases, "current"));
    NodeFS.symlinkSync(baseline, NodePath.join(releases, "current"));
    const unstamped = install({ HOBOTNICA_HOME: stagedHome }, "--staged");
    expect(unstamped.status, unstamped.stderr).toBe(0);
    expect(unstamped.stdout).toContain(`  Selected: ${baseline} (${releases}/current)\n`);
    expect(unstamped.stdout).toContain(
      `  Built:    unknown (unstamped baseline) (${releases}/current/dist/bin.mjs)\n`,
    );
    expect(unstamped.stdout).not.toContain(`  Built:    ${head}`);

    const stock = NodePath.join(home, ".t3/build-info.json");
    NodeFS.mkdirSync(NodePath.dirname(stock));
    const stockSha = "d".repeat(40);
    NodeFS.writeFileSync(stock, JSON.stringify({ commitSha: stockSha }));
    NodeFS.rmSync(NodePath.join(dist, "build-info.json"));
    NodeFS.symlinkSync(stock, NodePath.join(dist, "build-info.json"));
    const linked = install({});
    expect(linked.status).toBe(1);
    expect(linked.stderr).toContain("refusing BUILD_INFO");
    expect(linked.stdout).not.toContain(stockSha);
    expect(linked.stderr).not.toContain(stockSha);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});
