// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone Node release check invoked before workspace dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const defaultRoot = NodePath.resolve(import.meta.dirname, "..");

export const jsonManifests = [
  "apps/server/package.json",
  "apps/cockpit/package.json",
  "packages/contracts/package.json",
  "apps/desktop/tauri.conf.json",
];
export const cargoManifest = "apps/desktop/Cargo.toml";
export const cargoLock = "apps/desktop/Cargo.lock";
export const VERSION_MANIFESTS = [
  ...jsonManifests,
  cargoManifest,
  cargoLock,
  "CHANGELOG.md",
] as const;
export const cargoManifestVersion =
  /(^\[package\]\r?\n(?:(?!\[)[^\r\n]*\r?\n)*?version\s*=\s*")([^"\r\n]+)(")/m;
export const cargoLockVersion =
  /(^\[\[package\]\]\r?\nname = "hobotnica-desktop"\r?\nversion = ")([^"\r\n]+)(")/m;
export const readSource = (path: string, rootDir = defaultRoot) =>
  NodeFS.readFileSync(NodePath.join(rootDir, path), "utf8");

const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const releaseSemver =
  /^(0|[1-9]\d*)\.([0-9])\.([0-9])(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseSemver(version: unknown): {
  readonly core: readonly [bigint, bigint, bigint];
  readonly prerelease: ReadonlyArray<string>;
  readonly build: string | undefined;
} | null {
  if (typeof version !== "string" || version !== version.trim()) return null;
  const match = semver.exec(version);
  if (!match) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((identifier) => /^0\d+$/.test(identifier))) return null;
  return {
    core: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)],
    prerelease,
    build: match[5],
  };
}

export function isSemver(version: unknown): version is string {
  return parseSemver(version) !== null;
}

// Project release versions cap minor and patch at a single digit (0-9), rolling
// over instead of using .10 (e.g. 0.4.9 -> 0.5.0, 0.9.9 -> 1.0.0).
export function isReleaseVersion(version: unknown): version is string {
  return isSemver(version) && releaseSemver.test(version);
}

export function rolloverVersion(version: string): string {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`Invalid SemVer version: ${version}`);
  let [major, minor, patch] = parsed.core;
  if (patch >= 10n) {
    minor += 1n;
    patch = 0n;
  }
  if (minor >= 10n) {
    major += 1n;
    minor = 0n;
    patch = 0n;
  }
  const suffix = `${parsed.prerelease.length > 0 ? `-${parsed.prerelease.join(".")}` : ""}${parsed.build ? `+${parsed.build}` : ""}`;
  return `${major}.${minor}.${patch}${suffix}`;
}

export function changelogReleaseVersions(changelog: string) {
  return Array.from(
    changelog.matchAll(/^## \[([^\]\r\n]+)\](?=[ \t\r]|$)/gm),
    (match) => match[1]!,
  ).filter((version) => version !== "Unreleased");
}

export function readChangelogVersion(rootDir = defaultRoot) {
  return changelogReleaseVersions(readSource("CHANGELOG.md", rootDir))[0];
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
const footerLink = /^\[[^\]\r\n]+\]:[ \t]*\S/;
const markdownHeading = /^#{1,6}(?:\s|$)/;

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

// Extracts the release notes body under `## [version]` up to the next `## `
// heading or footer reference link, requiring at least one non-subheading line.
export function extractReleaseNotes(changelog: string, version: string): string | null {
  const heading = `## [${version}]`;
  const lines = changelog.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const start = lines.findIndex(
    (line) => line.trimEnd() === heading || line.startsWith(`${heading} - `),
  );
  if (start === -1) return null;
  const end = lines.findIndex(
    (line, index) => index > start && (line.startsWith("## ") || footerLink.test(line)),
  );
  const section = lines.slice(start + 1, end === -1 ? undefined : end);
  let first = 0;
  while (first < section.length && !/\S/.test(section[first]!)) first += 1;
  let last = section.length - 1;
  while (last >= first && !/\S/.test(section[last]!)) last -= 1;
  if (first > last) return null;
  const trimmed = section.slice(first, last + 1);
  if (!trimmed.some((line) => /\S/.test(line) && !markdownHeading.test(line.trim()))) {
    return null;
  }
  return `${trimmed.join("\n")}\n`;
}

// Matches the notes release.yml publishes via extractReleaseNotes.
export function hasReleaseNotes(changelog: string, version: string) {
  return extractReleaseNotes(changelog, version) !== null;
}

// Matches on the label alone, so entries changelogLinks skips (titled, empty,
// malformed) are still replaced, and folds duplicates into the first one.
function setFooterLink(changelog: string, label: string, target: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let found = false;
  const updated = changelog.replace(
    new RegExp(`^\\[${escaped}\\]:[^\\r\\n]*(\\r?\\n|$)`, "gm"),
    (_line, eol: string) => {
      if (found) return "";
      found = true;
      return `[${label}]: ${target}${eol}`;
    },
  );
  return found ? updated : undefined;
}

// Moves the [Unreleased] notes under a new release heading and points the
// compare links at it. Re-running for the latest release only repairs links.
export function releaseChangelog(changelog: string, version: string, date: string) {
  const heading = /^## \[Unreleased\][ \t]*\r?$/m;
  if (!heading.test(changelog)) throw new Error("CHANGELOG.md has no ## [Unreleased] heading");
  const repo = unreleasedLink.exec(changelogLinks(changelog).get("Unreleased") ?? "")?.[1];
  if (!repo)
    throw new Error("CHANGELOG.md has no [Unreleased]: <repo>/compare/v<version>...HEAD link");

  const existing = changelogReleaseVersions(changelog);
  if (existing.includes(version) && existing[0] !== version)
    throw new Error(`CHANGELOG.md already lists ${version} below a newer release`);
  let updated = existing.includes(version)
    ? changelog
    : changelog.replace(heading, (line) => `${line}\n\n## [${version}] - ${date}`);
  const previous = changelogReleaseVersions(updated)[1];

  updated = setFooterLink(updated, "Unreleased", `${repo}/compare/v${version}...HEAD`) ?? updated;
  const target = previous
    ? `${repo}/compare/v${previous}...v${version}`
    : `${repo}/releases/tag/v${version}`;
  return (
    setFooterLink(updated, version, target) ??
    updated.replace(/^\[Unreleased\]:[^\r\n]*/m, (line) => `${line}\n[${version}]: ${target}`)
  );
}

function parseArgs(argv: ReadonlyArray<string>) {
  let rootDir = defaultRoot;
  let extractNotesVersion: string | undefined;
  const positional: Array<string> = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--root") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("--root requires a directory path");
      rootDir = NodePath.resolve(value);
      index += 1;
    } else if (arg === "--extract-notes") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("--extract-notes requires a version");
      extractNotesVersion = value;
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (!NodeFS.existsSync(rootDir) || !NodeFS.statSync(rootDir).isDirectory()) {
    throw new Error(`Root directory does not exist: ${rootDir}`);
  }
  return { rootDir, extractNotesVersion, positional };
}

if (import.meta.main) {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    parsed = { rootDir: defaultRoot, extractNotesVersion: undefined, positional: [] };
  }
  if (process.exitCode !== 1 && parsed.extractNotesVersion !== undefined) {
    if (parsed.positional.length > 0) {
      console.error("Unexpected positional arguments with --extract-notes.");
      process.exitCode = 1;
    } else {
      const notes = extractReleaseNotes(
        readSource("CHANGELOG.md", parsed.rootDir),
        parsed.extractNotesVersion,
      );
      if (notes === null) {
        console.error(`CHANGELOG.md has no release notes for ${parsed.extractNotesVersion}.`);
        process.exitCode = 1;
      } else {
        process.stdout.write(notes);
      }
    }
  } else if (process.exitCode !== 1) {
    const { rootDir, positional } = parsed;
    const rows = [
      ...jsonManifests.map((file) => ({
        file,
        version: JSON.parse(readSource(file, rootDir)).version as unknown,
      })),
      {
        file: cargoManifest,
        version: cargoManifestVersion.exec(readSource(cargoManifest, rootDir))?.[2],
      },
      {
        file: `${cargoLock} (hobotnica-desktop)`,
        version: cargoLockVersion.exec(readSource(cargoLock, rootDir))?.[2],
      },
      { file: "CHANGELOG.md (latest release)", version: readChangelogVersion(rootDir) },
    ];
    const [tagVersion, ...extra] = positional;
    const expected = tagVersion ?? rows[0]?.version;
    const changelog = readSource("CHANGELOG.md", rootDir);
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
}
