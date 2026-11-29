// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone Node release check invoked before workspace dependencies are installed.
import * as NodeFS from "node:fs";

export const jsonManifests = [
  "apps/server/package.json",
  "apps/cockpit/package.json",
  "packages/contracts/package.json",
  "apps/desktop/tauri.conf.json",
];
export const cargoManifest = "apps/desktop/Cargo.toml";
export const cargoLock = "apps/desktop/Cargo.lock";
export const cargoManifestVersion =
  /(^\[package\]\r?\n(?:(?!\[)[^\r\n]*\r?\n)*?version\s*=\s*")([^"\r\n]+)(")/m;
export const cargoLockVersion =
  /(^\[\[package\]\]\r?\nname = "hobotnica-desktop"\r?\nversion = ")([^"\r\n]+)(")/m;
export const readSource = (path: string) =>
  NodeFS.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isSemver(version: unknown): version is string {
  if (typeof version !== "string" || version !== version.trim()) return false;
  const match = semver.exec(version);
  return match !== null && !match[4]?.split(".").some((identifier) => /^0\d+$/.test(identifier));
}

export function readChangelogVersion() {
  return Array.from(
    readSource("CHANGELOG.md").matchAll(/^## \[([^\]\r\n]+)\](?=[ \t\r]|$)/gm),
  ).find((match) => match[1] !== "Unreleased")?.[1];
}

if (import.meta.main) {
  const rows = [
    ...jsonManifests.map((file) => ({
      file,
      version: JSON.parse(readSource(file)).version as unknown,
    })),
    { file: cargoManifest, version: cargoManifestVersion.exec(readSource(cargoManifest))?.[2] },
    {
      file: `${cargoLock} (hobotnica-desktop)`,
      version: cargoLockVersion.exec(readSource(cargoLock))?.[2],
    },
    { file: "CHANGELOG.md (latest release)", version: readChangelogVersion() },
  ];
  const [tagVersion, ...extra] = process.argv.slice(2);
  const expected = tagVersion ?? rows[0]?.version;
  if (extra.length > 0 || !isSemver(expected) || rows.some(({ version }) => version !== expected)) {
    console.error(
      `Expected every release version to match ${String(expected)} and be valid SemVer.`,
    );
    console.table(
      rows.map(({ file, version }) => ({
        file,
        version: version ?? "(missing)",
        matches: isSemver(version) && version === expected,
      })),
    );
    process.exitCode = 1;
  } else {
    console.log(expected);
  }
}
