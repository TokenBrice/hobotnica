import * as NodeFS from "node:fs";
import {
  cargoLock,
  cargoLockVersion,
  cargoManifest,
  cargoManifestVersion,
  isSemver,
  jsonManifests,
  readSource,
  releaseChangelog,
} from "./check-versions.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [version, ...extra] = args.filter((arg) => arg !== "--dry-run");
if (!isSemver(version) || extra.length > 0) {
  console.error("Usage: node scripts/release-bump.mjs <semver> [--dry-run]");
  process.exit(1);
}

const today = new Date().toISOString().slice(0, 10);

function hasReleaseNotes(changelog, release) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`## [${release}]`));
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, end === -1 ? undefined : end).some((line) => /\S/.test(line));
}

function bumpCargoVersion(file, pattern) {
  const contents = readSource(file);
  if (!pattern.test(contents))
    throw new Error(`Could not locate hobotnica-desktop version in ${file}`);
  return contents.replace(pattern, (_match, before, _version, after) => before + version + after);
}

const updates = [
  ...jsonManifests.map((file) => {
    const contents = readSource(file);
    if (!isSemver(JSON.parse(contents).version))
      throw new Error(`Invalid current version in ${file}`);
    const updated = contents.replace(
      /^(  "version": ")[^"\r\n]+(")/m,
      (_match, before, after) => before + version + after,
    );
    if (JSON.parse(updated).version !== version)
      throw new Error(`Could not update version in ${file}`);
    return [file, updated];
  }),
  [cargoManifest, bumpCargoVersion(cargoManifest, cargoManifestVersion)],
  [cargoLock, bumpCargoVersion(cargoLock, cargoLockVersion)],
  ["CHANGELOG.md", releaseChangelog(readSource("CHANGELOG.md"), version, today)],
];

for (const [file, contents] of updates) {
  if (contents === readSource(file)) continue;
  if (!dryRun) NodeFS.writeFileSync(new URL(`../${file}`, import.meta.url), contents);
  console.log(`${dryRun ? "Would update" : "Updated"} ${file} to ${version}`);
}

if (!hasReleaseNotes(updates.at(-1)[1], version)) {
  console.log(
    `CHANGELOG.md has no notes under ## [${version}]; add them before tagging v${version}.`,
  );
}
