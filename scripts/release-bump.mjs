import * as NodeFS from "node:fs";
import {
  cargoLock,
  cargoLockVersion,
  cargoManifest,
  cargoManifestVersion,
  isSemver,
  jsonManifests,
  readChangelogVersion,
  readSource,
} from "./check-versions.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [version, ...extra] = args.filter((arg) => arg !== "--dry-run");
if (!isSemver(version) || extra.length > 0) {
  console.error("Usage: node scripts/release-bump.mjs <semver> [--dry-run]");
  process.exit(1);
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
];
const changelogVersion = readChangelogVersion();

for (const [file, contents] of updates) {
  if (contents === readSource(file)) continue;
  if (!dryRun) NodeFS.writeFileSync(new URL(`../${file}`, import.meta.url), contents);
  console.log(`${dryRun ? "Would update" : "Updated"} ${file} to ${version}`);
}

if (changelogVersion !== version) {
  console.log(
    `Add ## [${version}] - YYYY-MM-DD as the latest release in CHANGELOG.md, then run vp run check:versions.`,
  );
}
