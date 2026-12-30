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
