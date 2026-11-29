const unquote = (value: string): string => {
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (value.startsWith('"')) return JSON.parse(value);
  return value;
};

// Parse pnpm's indented lockfile mappings, preserving package metadata as written.
function entries(yaml: string, indent: number) {
  const result = new Map<string, { value: string; body: string }>();
  for (const block of yaml.split(new RegExp(`^ {${indent}}(?=\\S)`, "m"))) {
    const newline = block.indexOf("\n");
    const header = newline === -1 ? block : block.slice(0, newline);
    const match = /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^#].*?):(?:[ \t]+(.*)|$)/.exec(header);
    if (!match) continue;
    result.set(unquote(match[1]!), {
      value: match[2] ?? "",
      body: newline === -1 ? "" : block.slice(newline + 1).trimEnd(),
    });
  }
  return result;
}

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const serialize = (key: string, entry: { value: string; body: string }) =>
  `${key}:${entry.value ? ` ${entry.value}` : ""}${entry.body ? `\n${entry.body}` : ""}`;

const snapshotKey = (name: string, version: string) =>
  version.split("(", 1)[0]!.includes("@") ? version : `${name}@${version}`;

export function deriveRuntimeLockfile(
  workspaceLockfile: string,
  importer: string,
  dependencies: Readonly<Record<string, string>>,
): string {
  // pnpm 12 may prepend a separate lockfile document for config dependencies.
  const workspace = entries(
    workspaceLockfile
      .replaceAll("\r\n", "\n")
      .split(/^---[ \t]*$/m)
      .at(-1)!,
    0,
  );
  const importerEntry = entries(workspace.get("importers")?.body ?? "", 2).get(importer);
  const direct = entries(entries(importerEntry?.body ?? "", 4).get("dependencies")?.body ?? "", 6);
  const packages = entries(workspace.get("packages")?.body ?? "", 2);
  const snapshots = entries(workspace.get("snapshots")?.body ?? "", 2);
  const selectedPackages = new Map<string, string>();
  const selectedSnapshots = new Map<string, string>();

  function include(key: string) {
    if (selectedSnapshots.has(key)) return;
    const nameAndVersion = key.split("(", 1)[0]!;
    const snapshot = snapshots.get(key);
    const pkg = packages.get(nameAndVersion);
    if (!pkg || !snapshot) throw new Error(`Missing runtime package ${key} in pnpm-lock.yaml.`);
    // shortcut: standalone releases have no patch files, copy patches before staging patched packages.
    if (key.includes("(patch_hash="))
      throw new Error(`Cannot stage patched runtime package ${key}.`);
    selectedPackages.set(nameAndVersion, serialize(`  ${quote(nameAndVersion)}`, pkg));
    selectedSnapshots.set(key, serialize(`  ${quote(key)}`, snapshot));
    const fields = entries(snapshot.body, 4);
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [name, ref] of entries(fields.get(field)?.body ?? "", 6)) {
        include(snapshotKey(name, unquote(ref.value)));
      }
    }
  }

  const importerDependencies = Object.entries(dependencies).map(([name, specifier]) => {
    const versionEntry = entries(direct.get(name)?.body ?? "", 8).get("version");
    if (!versionEntry) {
      throw new Error(`Missing runtime dependency ${name} in pnpm-lock.yaml importer ${importer}.`);
    }
    const version = unquote(versionEntry.value);
    if (version.split("(", 1)[0] !== specifier) {
      throw new Error(
        `Runtime dependency ${name}@${specifier} does not match ${version} in pnpm-lock.yaml.`,
      );
    }
    include(`${name}@${version}`);
    return `      ${quote(name)}:\n        specifier: ${quote(specifier)}\n        version: ${quote(version)}`;
  });

  const settings = workspace.get("settings");
  return (
    [
      "lockfileVersion: '9.0'",
      ...(settings ? [serialize("settings", settings)] : []),
      importerDependencies.length > 0
        ? `importers:\n  .:\n    dependencies:\n${importerDependencies.join("\n")}`
        : "importers:\n  .: {}",
      ...(selectedPackages.size > 0
        ? ["packages:\n" + [...selectedPackages.values()].join("\n")]
        : []),
      ...(selectedSnapshots.size > 0
        ? ["snapshots:\n" + [...selectedSnapshots.values()].join("\n")]
        : []),
    ].join("\n\n") + "\n"
  );
}
