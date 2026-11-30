// @effect-diagnostics nodeBuiltinImport:off - Exercises the Linux shell installer against a fake user service and home.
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
    const nodeBin = NodePath.join(home, ".volta/bin");
    const calls = NodePath.join(home, "systemctl.log");
    const serverBin = NodePath.join(home, "fixture.mjs");
    NodeFS.mkdirSync(nodeBin, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(home, ".local/bin"), { recursive: true });
    NodeFS.writeFileSync(serverBin, "");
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
    const install = (env: Record<string, string> = {}, ...args: string[]) =>
      NodeChildProcess.spawnSync(
        "bash",
        [NodePath.join(repo, "packaging/linux/install-user-service.sh"), ...args],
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

    const upgrade = install();
    expect(upgrade.status, upgrade.stderr).toBe(0);
    expect(upgrade.stderr).toContain("version-manager Node path");
    expect(upgrade.stderr).not.toContain("HYPRLAND_INSTANCE_SIGNATURE");
    expect(NodeFS.readFileSync(desktop, "utf8")).toContain("Icon=hobotnica");
    expect(NodeFS.readFileSync(`${desktop}.bak`, "utf8")).toBe("locally customized\n");
    expect(NodeFS.readFileSync(icon)).toEqual(
      NodeFS.readFileSync(NodePath.join(repo, "apps/cockpit/public/favicon.svg")),
    );
    expect(NodeFS.readFileSync(calls, "utf8")).toBe(
      "--user is-active --quiet hobotnica.service\n--user show -p FragmentPath --value hobotnica.service\n--user daemon-reload\n--user restart hobotnica.service\n--user show-environment\n",
    );

    const stagedHome = NodePath.join(home, "local-staged-home");
    const releaseRoot = NodePath.join(stagedHome, "releases");
    const sha = "a".repeat(40);
    const stagedBin = NodePath.join(releaseRoot, sha, "dist/bin.mjs");
    NodeFS.mkdirSync(NodePath.dirname(stagedBin), { recursive: true });
    NodeFS.writeFileSync(stagedBin, "");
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
    const stagedConfig = NodePath.join(stagedHome, "config");
    const staged = install(
      { HOBOTNICA_HOME: stagedHome, XDG_CONFIG_HOME: stagedConfig, XDG_DATA_HOME: stagedHome },
      "--staged",
      "--no-enable",
    );
    expect(staged.status, staged.stderr).toBe(0);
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

    const sentinel = NodePath.join(home, "sentinel");
    NodeFS.linkSync(desktop + ".bak", sentinel);
    NodeFS.unlinkSync(service);
    NodeFS.linkSync(sentinel, service);
    const secondEdit = "second local customization\n";
    NodeFS.writeFileSync(desktop, secondEdit);
    const secondUpgrade = install({}, "--no-enable");
    expect(secondUpgrade.status, secondUpgrade.stderr).toBe(0);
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
    NodeFS.unlinkSync(icon);
    NodeFS.symlinkSync(excludedIconTarget, icon);
    const rejected = install({}, "--no-enable");
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("refusing TARGET_ICON");
    expect(NodeFS.readFileSync(excludedIconTarget, "utf8")).toBe("untouched");
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});
