/** Keep bundler externals and staged runtime dependency roots aligned. */
// Filesystem-loaded externals need dependencies outside the bundle.
const CLI_RUNTIME_EXTERNAL_PREFIXES = [
  // Playwright reads package.json and browsers.json beside its runtime modules.
  "playwright-core",
  "node-gyp-build",
  "bufferutil",
  "utf-8-validate",
] as const;

export function isRuntimeExternalCliDependency(id: string): boolean {
  return CLI_RUNTIME_EXTERNAL_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/** Use neverBundle: false from alwaysBundle means no opinion and leaves transitive packages bundled. */
export function isExternalCliDependency(id: string): boolean {
  return isRuntimeExternalCliDependency(id);
}

export function shouldBundleCliDependency(id: string): boolean {
  if (id.startsWith("node:")) return false;
  return !isExternalCliDependency(id);
}

/** Staged runtime dependencies include bundled-out externals plus dynamically required undici. */
export function selectStagedRuntimeDependencies(
  dependencies: Readonly<Record<string, string>>,
): Record<string, string> {
  const selected = Object.fromEntries(
    Object.entries(dependencies).filter(([name]) => isRuntimeExternalCliDependency(name)),
  );
  // The outbound HTTP bootstrap loads undici via createRequire, outside the bundler's import graph.
  if (dependencies.undici !== undefined) {
    selected.undici = dependencies.undici;
  }
  return selected;
}

/** moduleCount distinguishes a clean bundle from a scan that saw no modules. */
export function findInlinedExternalPackages(modulePaths: Iterable<string>): {
  readonly moduleCount: number;
  readonly inlined: ReadonlyArray<string>;
  readonly inlinedPackages: ReadonlyArray<string>;
} {
  const packagePattern = /node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//g;

  let moduleCount = 0;
  const inlined = new Set<string>();
  const inlinedPackages = new Set<string>();
  for (const modulePath of modulePaths) {
    moduleCount += 1;
    for (const candidate of modulePath.matchAll(packagePattern)) {
      const name = candidate[1];
      if (name === undefined || name === ".pnpm" || inlinedPackages.has(name)) continue;
      inlinedPackages.add(name);
      if (isExternalCliDependency(name)) inlined.add(name);
    }
  }

  return {
    moduleCount,
    inlined: [...inlined].sort(),
    inlinedPackages: [...inlinedPackages].sort(),
  };
}
