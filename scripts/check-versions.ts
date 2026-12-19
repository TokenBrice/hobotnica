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
const releaseSemver =
  /^(0|[1-9]\d*)\.([0-9])\.([0-9])(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isSemver(version: unknown): version is string {
  if (typeof version !== "string" || version !== version.trim()) return false;
  const match = semver.exec(version);
  return match !== null && !match[4]?.split(".").some((identifier) => /^0\d+$/.test(identifier));
}

// Project release versions cap minor and patch at a single digit (0-9), rolling
// over instead of using .10 (e.g. 0.4.9 -> 0.5.0, 0.9.9 -> 1.0.0).
export function isReleaseVersion(version: unknown): version is string {
  return isSemver(version) && releaseSemver.test(version);
}

export function rolloverVersion(version: string): string {
  if (!isSemver(version)) throw new Error(`Invalid SemVer version: ${version}`);
  const match = semver.exec(version)!;
  let major = BigInt(match[1]!);
  let minor = BigInt(match[2]!);
  let patch = BigInt(match[3]!);
  if (patch >= 10n) {
    minor += 1n;
    patch = 0n;
  }
  if (minor >= 10n) {
    major += 1n;
    minor = 0n;
    patch = 0n;
  }
  const suffix = `${match[4] ? `-${match[4]}` : ""}${match[5] ? `+${match[5]}` : ""}`;
  return `${major}.${minor}.${patch}${suffix}`;
}

export function changelogReleaseVersions(changelog: string) {
  return Array.from(
    changelog.matchAll(/^## \[([^\]\r\n]+)\](?=[ \t\r]|$)/gm),
    (match) => match[1]!,
  ).filter((version) => version !== "Unreleased");
}

export function readChangelogVersion() {
  return changelogReleaseVersions(readSource("CHANGELOG.md"))[0];
}

export function changelogLinks(changelog: string) {
  return new Map(
    Array.from(
      changelog.matchAll(/^\[([^\]\r\n]+)\]:[ \t]*(\S+)[ \t]*\r?$/gm),
      (match) => [match[1]!, match[2]!] as const,
    ),
  );
}

const unreleasedLink = /^(\S+)\/compare\/v(\S+?)\.\.\.HEAD$/;

export function unreleasedLinkBase(changelog: string) {
  return unreleasedLink.exec(changelogLinks(changelog).get("Unreleased") ?? "")?.[2];
}

export function releaseLinkVersion(changelog: string, version: string) {
  const releases = changelogReleaseVersions(changelog);
  const index = releases.indexOf(version);
  const target = changelogLinks(changelog).get(version);
  if (index === -1 || target === undefined) return undefined;
  const previous = releases[index + 1];
  const compare = /\/compare\/v(\S+?)\.\.\.v(\S+)$/.exec(target);
  if (compare) return compare[1] === previous ? compare[2] : undefined;
  return previous === undefined ? /\/releases\/tag\/v(\S+)$/.exec(target)?.[1] : undefined;
}

// Matches the notes release.yml publishes: the lines under the release heading
// up to the next ## heading.
export function hasReleaseNotes(changelog: string, version: string) {
  const heading = `## [${version}]`;
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line === heading || line.startsWith(`${heading} - `));
  if (start === -1) return false;
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, end === -1 ? undefined : end).some((line) => /\S/.test(line));
}

// Moves the [Unreleased] notes under a new release heading and points the
// compare links at it. Re-running for the latest release only repairs links.
export function releaseChangelog(changelog: string, version: string, date: string) {
  const heading = /^## \[Unreleased\][ \t]*\r?$/m;
  if (!heading.test(changelog)) throw new Error("CHANGELOG.md has no ## [Unreleased] heading");
  const links = changelogLinks(changelog);
  const repo = unreleasedLink.exec(links.get("Unreleased") ?? "")?.[1];
  if (!repo)
    throw new Error("CHANGELOG.md has no [Unreleased]: <repo>/compare/v<version>...HEAD link");

  const existing = changelogReleaseVersions(changelog);
  if (existing.includes(version) && existing[0] !== version)
    throw new Error(`CHANGELOG.md already lists ${version} below a newer release`);
  let updated = existing.includes(version)
    ? changelog
    : changelog.replace(heading, (line) => `${line}\n\n## [${version}] - ${date}`);
  const previous = changelogReleaseVersions(updated)[1];

  updated = updated.replace(
    /^(\[Unreleased\]:[ \t]*)\S+/m,
    (_match, label: string) => `${label}${repo}/compare/v${version}...HEAD`,
  );
  if (!links.has(version)) {
    const target = previous
      ? `${repo}/compare/v${previous}...v${version}`
      : `${repo}/releases/tag/v${version}`;
    updated = updated.replace(
      /^\[Unreleased\]:[^\r\n]*/m,
      (line) => `${line}\n[${version}]: ${target}`,
    );
  }
  return updated;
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
  const changelog = readSource("CHANGELOG.md");
  rows.push(
    {
      file: `CHANGELOG.md ([${String(expected)}] compare link)`,
      version: isSemver(expected) ? releaseLinkVersion(changelog, expected) : undefined,
    },
    { file: "CHANGELOG.md ([Unreleased] compare base)", version: unreleasedLinkBase(changelog) },
    {
      file: `CHANGELOG.md ([${String(expected)}] release notes)`,
      version: isSemver(expected) && hasReleaseNotes(changelog, expected) ? expected : undefined,
    },
  );
  if (
    extra.length > 0 ||
    !isReleaseVersion(expected) ||
    rows.some(({ version }) => version !== expected)
  ) {
    console.error(
      `Expected every release version to match ${String(expected)}, be a valid single-digit minor/patch SemVer, and have release notes.`,
    );
    if (isSemver(expected) && !isReleaseVersion(expected)) {
      console.error(
        `Minor and patch versions must be single digits (0-9); roll over ${expected} to ${rolloverVersion(expected)}.`,
      );
    }
    console.table(
      rows.map(({ file, version }) => ({
        file,
        version: version ?? "(missing)",
        matches: isReleaseVersion(version) && version === expected,
      })),
    );
    process.exitCode = 1;
  } else {
    console.log(expected);
  }
}
