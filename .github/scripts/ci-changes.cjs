// Unknown paths run every job; recognized packages pull in their dependents.
// scripts/check-changed.ts shares these decisions so local checks match CI.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const INERT = [
  /^docs\//,
  /^\.(agents|claude|cursor|vscode|devcontainer)\//,
  // A worktree may link .repos instead of holding the directory.
  /^\.repos(\/|$)/,
  /^\.github\/ISSUE_TEMPLATE\//,
  /^\.github\/pull_request_template\.md$/,
  /^\.github\/SECURITY\.md$/,
  /^\.github\/dependabot\.yml$/,
  /^assets\/brand\//,
  /^[^/]+\.md$/,
  /^hobotnica\.json$/,
  /^LICENSE$/,
  /^\.(ignore|gitignore|gitattributes|env\.example)$/,
];

// Every JS package reads these, but the desktop shell does not. The root vite.config.ts and
// everything it imports belong here; check-changed.test.ts pins its imports.
const ALL_JS = [
  /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\.cjs)$/,
  /^(vite\.config\.ts|tsconfig[^/]*\.json)$/,
  /^(patches|apps\/cockpit\/deps|oxlint-plugin-hobotnica)\//,
  /^\.github\/actions\/setup-(ci-deps|chromium)\//,
  /^scripts\/lib\/cockpitAllowedShared\.ts$/,
  // Vitest setup files, what they import, and the root config's test helpers.
  /^packages\/shared\/src\/testing\/(vitestDefaults|longTempDir|providerEnv|gitEnv|gitRepositoryEnv|workerLimit)\.ts$/,
  /^packages\/provider-testing\/src\/globalSetupTemplateGitRepo\.ts$/,
];

// Includes cross-package reads absent from package.json dependencies.
const EXTRA_OWNERS = [
  [/^scripts\/lib\/cockpit-budgets\.ts$/, ["@hobotnica/cockpit", "hobotnica"]],
  [/^scripts\/smoke-installed-artifact\.ts$/, ["@hobotnica/cockpit", "hobotnica"]],
  // LinuxPackaging.test.ts asserts on the packaging README too.
  [/^packaging\/linux\//, ["hobotnica"]],
  [/^apps\/desktop\/icons\/128x128\.png$/, ["@hobotnica/cockpit", "hobotnica"]],
  // scripts/pre-push-hook.test.ts runs the git hooks.
  [/^\.vite-hooks\//, ["@hobotnica/scripts"]],
  // cssAudit.test.ts reads the theme mapping.
  [/^apps\/server\/src\/bridge\/ThemeSyncService\.ts$/, ["@hobotnica/cockpit"]],
  // Tests in scripts/ load or read these.
  [/^apps\/cockpit\/vite\.config\.ts$/, ["@hobotnica/scripts"]],
  [/^\.github\/scripts\/(auto-release|release-gate)\.mjs$/, ["@hobotnica/scripts"]],
  [/^\.github\/workflows\/(release|auto-release)\.yml$/, ["@hobotnica/scripts"]],
  [/^knip\.jsonc$/, ["@hobotnica/scripts"]],
];

// Only a leaf test of these packages reads the file, so their dependents stay unaffected.
const EXTRA_TEST_ONLY_OWNERS = [
  // htmlRender.test.ts checks the bridge's protocol strings.
  [
    /^apps\/cockpit\/src\/(state\/htmlRenderBridge\.ts|components\/HtmlRenderFrame\.tsx)$/,
    ["@hobotnica/shared"],
  ],
];

// A test file nothing imports affects only its own package. Shared test helpers,
// setup files, and testing packages are imported, so they still reach dependents.
const LEAF_TEST = /\.test\.(ts|tsx|mts|mjs|js|cjs)$/;
const SHARED_TEST_CODE =
  /(^|\/)(testkit|testUtils|testFixtures)\/|\.setup\.|^packages\/[^/]+-testing\//;
// Fixtures only markdownText.test.ts reads.
const LEAF_FIXTURES = new Set([
  "packages/shared/src/testing/markdownTextCorpus.ts",
  "packages/shared/src/__fixtures__/markdownText.golden.json",
]);
const isLeafTest = (file) =>
  LEAF_FIXTURES.has(file) || (LEAF_TEST.test(file) && !SHARED_TEST_CODE.test(file));

// These tests read other packages without declaring runtime dependencies.
const TEST_ONLY_DEPS = { hobotnica: ["@hobotnica/cockpit"] };
// The server bundles the cockpit build without importing it.
const BUILD_ONLY_DEPS = { hobotnica: ["@hobotnica/cockpit"] };

const OWN_TEST_JOB = new Set(["hobotnica", "@hobotnica/cockpit", "@hobotnica/monorepo"]);
const DESKTOP = /^(apps\/desktop\/|rust-toolchain\.toml$)/;
// Paths whose changes make CI run Test Desktop (explicit DESKTOP inputs plus fail-open CI workflow).
const DESKTOP_INPUTS = ["apps/desktop", "rust-toolchain.toml", ".github/workflows/ci.yml"];

function readWorkspace() {
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (entry) patterns.push(entry[1]);
  }

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    const parentPath = path.join(root, parent);
    if (!fs.existsSync(parentPath)) return [];
    return fs.readdirSync(parentPath).map((name) => `${parent}/${name}`);
  });

  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

// [] means inert; null means unknown and requires every job.
function ownersOf(file, packages) {
  // Nothing imports a leaf test, so the readers behind EXTRA_OWNERS never see it.
  const extra = isLeafTest(file)
    ? []
    : EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  if (DESKTOP.test(file)) return extra;

  const owner = packages
    .filter((pkg) => file.startsWith(`${pkg.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (owner) return [owner.name, ...extra];
  return extra.length > 0 ? extra : null;
}

function decide(files, packages, full) {
  const all = new Set(packages.map((pkg) => pkg.name));
  let affected = new Set();
  // Packages whose tests run without affecting their dependents or the build.
  const testOnlyOwners = new Set();
  let failOpen = files === null;
  let allJs = false;

  for (const file of files ?? []) {
    if (
      !DESKTOP.test(file) &&
      !isLeafTest(file) &&
      (ALL_JS.some((pattern) => pattern.test(file)) ||
        packages.some((pkg) => file === `${pkg.dir}/package.json`))
    ) {
      allJs = true;
      console.error(`Runs every JS job: ${file}`);
      continue;
    }
    const owners = ownersOf(file, packages);
    if (owners === null) {
      failOpen = true;
      console.error(`Runs everything: ${file}`);
    } else {
      for (const owner of owners) (isLeafTest(file) ? testOnlyOwners : affected).add(owner);
    }
    for (const [pattern, names] of EXTRA_TEST_ONLY_OWNERS) {
      if (pattern.test(file)) for (const name of names) testOnlyOwners.add(name);
    }
  }

  const everything = full || failOpen || allJs;
  if (everything) {
    affected = all;
  } else {
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of packages) {
        if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
          affected.add(pkg.name);
          grew = true;
        }
      }
    }
    for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
      if (deps.some((dep) => affected.has(dep))) affected.add(name);
    }
  }
  // Tests are not in the bundle, so a change to them alone does not rebuild it.
  const build = affected.has("hobotnica") || affected.has("@hobotnica/cockpit");
  for (const owner of testOnlyOwners) affected.add(owner);

  const tested = packages.filter(
    (pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name) && affected.has(pkg.name),
  );
  const has = (name) => affected.has(name);
  return {
    affected: [...affected].sort(),
    outputs: {
      typecheck: affected.size > 0,
      build,
      test: tested.length > 0,
      // Empty means every package when test is true.
      test_packages: everything ? "" : tested.map((pkg) => pkg.name).join(" "),
      test_cockpit: has("@hobotnica/cockpit"),
      test_server: has("hobotnica"),
      test_desktop: failOpen || (files ?? []).some((file) => DESKTOP.test(file)),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  const files =
    pathsIndex === -1
      ? null
      : fs
          .readFileSync(args[pathsIndex + 1], "utf8")
          .split("\n")
          .filter(Boolean);
  const { affected, outputs } = decide(files, readWorkspace(), args.includes("--full"));

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = { DESKTOP_INPUTS, readWorkspace, decide };

if (require.main === module) main();
