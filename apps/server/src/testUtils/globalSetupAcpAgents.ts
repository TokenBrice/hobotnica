// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Vitest global setup runs outside test Effect layers.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const ACP_AGENTS_PROVIDED_KEY = "hobotnica.acpAgents";

export interface BundledAcpAgents {
  readonly directory: string;
  readonly mock: string;
  readonly replay: string;
  readonly compileCache: string;
}

export interface AcpAgentsGlobalSetupProject {
  readonly provide: (key: string, value: unknown) => void;
}

const SCRIPTS = NodePath.resolve(import.meta.dirname, "../../scripts");
const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const CACHE_ROOT = NodePath.join(REPO_ROOT, "node_modules/.cache/hobotnica-acp-agents");
const UNUSED_ENTRY_MS = 24 * 60 * 60 * 1000;
const MANIFEST = "inputs.json";
const EVICTED_PREFIX = ".evict-";
const MAX_BUILD_ATTEMPTS = 3;
// Module resolution and the build options depend on these, but the bundler does not list them.
const CONFIG_INPUTS = [
  import.meta.filename,
  ...[
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    "tsconfig.effect.json",
    "apps/server/package.json",
    "apps/server/tsconfig.json",
    "packages/effect-acp/package.json",
    "packages/effect-acp/tsconfig.json",
    "packages/shared/package.json",
    "packages/shared/tsconfig.json",
  ].map((file) => NodePath.join(REPO_ROOT, file)),
];

type Inputs = Readonly<Record<string, string>>;

/** Writes both bundles into `directory`, reporting each source file before it is compiled. */
type CompileAcpAgents = (
  directory: string,
  onInput: (file: string) => Promise<void>,
) => Promise<void>;

type HashFile = (file: string) => Promise<string>;

const hashFile: HashFile = async (file) => NodeCrypto.hash("sha256", await NodeFSP.readFile(file));

/** Cached builds share most of their inputs, so one lookup reads each of them once. */
const memoizedHashFile = (): HashFile => {
  const hashes = new Map<string, Promise<string>>();
  return (file) => {
    const known = hashes.get(file);
    if (known !== undefined) return known;
    const hash = hashFile(file);
    hashes.set(file, hash);
    return hash;
  };
};

const isInputs = (value: unknown): value is Inputs =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((hash) => typeof hash === "string");

const isUnchanged = async (inputs: Inputs, hash: HashFile) => {
  try {
    const matches = await Promise.all(
      Object.entries(inputs).map(async ([file, recorded]) => (await hash(file)) === recorded),
    );
    return matches.every(Boolean);
  } catch {
    // An input that no longer exists.
    return false;
  }
};

const isNonEmptyFile = async (file: string) => {
  const stat = await NodeFSP.stat(file).catch(() => undefined);
  return stat !== undefined && stat.isFile() && stat.size > 0;
};

const bundlesIn = (directory: string): BundledAcpAgents => ({
  directory,
  mock: NodePath.join(directory, "mock.mjs"),
  replay: NodePath.join(directory, "replay.mjs"),
  compileCache: NodePath.join(directory, "compile-cache"),
});

const isCurrent = async (directory: string, hash: HashFile) => {
  const { mock, replay } = bundlesIn(directory);
  if (!(await isNonEmptyFile(mock)) || !(await isNonEmptyFile(replay))) return false;
  let inputs: unknown;
  try {
    inputs = JSON.parse(await NodeFSP.readFile(NodePath.join(directory, MANIFEST), "utf8"));
  } catch {
    // An unfinished or damaged build.
    return false;
  }
  return isInputs(inputs) && Object.keys(inputs).length > 0 && (await isUnchanged(inputs, hash));
};

/** Newest first: the entry another run just used is the likeliest match. */
const newestFirst = async (entries: ReadonlyArray<string>) => {
  const stamped = await Promise.all(
    entries.map(async (entry) => ({
      entry,
      // An entry evicted since the listing sorts last and fails its lookup.
      mtimeMs: (await NodeFSP.stat(entry).catch(() => undefined))?.mtimeMs ?? 0,
    })),
  );
  return stamped.toSorted((left, right) => right.mtimeMs - left.mtimeMs).map(({ entry }) => entry);
};

const isExpired = async (entry: string, now: Date) => {
  const stat = await NodeFSP.stat(entry).catch(() => undefined);
  return stat !== undefined && now.getTime() - stat.mtimeMs > UNUSED_ENTRY_MS;
};

const removeEvicted = (directory: string) =>
  // A run that crashed leaves the directory behind; the next one retries.
  NodeFSP.rm(directory, { recursive: true, force: true }).catch(() => undefined);

// Renaming first means another run either finds the whole entry or none of it.
const evict = async (cacheRoot: string, entry: string, now: Date) => {
  const evicted = NodePath.join(cacheRoot, `${EVICTED_PREFIX}${NodeCrypto.randomUUID()}`);
  try {
    await NodeFSP.rename(entry, evicted);
  } catch {
    // Another run evicted it first.
    return;
  }
  // Another run picked the entry between the age check and the rename, so give it back.
  if (!(await isExpired(evicted, now))) {
    await NodeFSP.rename(evicted, entry);
    return;
  }
  await removeEvicted(evicted);
};

const findCachedBundles = async (entries: ReadonlyArray<string>, now: Date) => {
  const hash = memoizedHashFile();
  for (const entry of await newestFirst(entries)) {
    if (!(await isCurrent(entry, hash))) continue;
    try {
      await NodeFSP.utimes(entry, now, now);
    } catch (cause) {
      // Another run evicted the entry after the check above.
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw cause;
    }
    return bundlesIn(entry);
  }
  return undefined;
};

const compileAcpAgents: CompileAcpAgents = async (directory, onInput) => {
  const { build } = await import("vite-plus");
  await build({
    configFile: false,
    logLevel: "silent",
    root: SCRIPTS,
    ssr: { noExternal: true },
    plugins: [
      {
        name: "hobotnica:acp-agent-inputs",
        enforce: "pre",
        async load(id) {
          const file = id.split("?", 1)[0]!;
          if (NodePath.isAbsolute(file)) await onInput(file);
          return null;
        },
      },
    ],
    build: {
      ssr: true,
      outDir: directory,
      rollupOptions: {
        input: {
          mock: NodePath.join(SCRIPTS, "acp-mock-agent.ts"),
          replay: NodePath.join(SCRIPTS, "acp-replay-agent.ts"),
        },
        output: { format: "es", entryFileNames: "[name].mjs" },
      },
    },
  });
};

/** Builds the mock and replay agent bundles, or reuses a cached build of the same input files. */
export async function buildAcpAgentBundles(
  cacheRoot = CACHE_ROOT,
  compile = compileAcpAgents,
): Promise<BundledAcpAgents> {
  await NodeFSP.mkdir(cacheRoot, { recursive: true });
  const names = await NodeFSP.readdir(cacheRoot);
  const entries = names
    .filter((name) => !name.startsWith(EVICTED_PREFIX))
    .map((name) => NodePath.join(cacheRoot, name));
  const now = new Date();
  // Picking an entry refreshes its age, so the sweep below keeps it.
  const cached = await findCachedBundles(entries, now);
  // Another run may still use an outdated entry, so only drop those no run has picked for a day.
  for (const entry of entries) {
    if (await isExpired(entry, now)) await evict(cacheRoot, entry, now);
  }
  for (const name of names) {
    const entry = NodePath.join(cacheRoot, name);
    if (name.startsWith(EVICTED_PREFIX) && (await isExpired(entry, now))) {
      await removeEvicted(entry);
    }
  }
  if (cached !== undefined) return cached;

  for (let attempt = 0; attempt < MAX_BUILD_ATTEMPTS; attempt++) {
    const directory = await NodeFSP.mkdtemp(NodePath.join(cacheRoot, "build-"));
    try {
      const inputs: Record<string, string> = {};
      const recordInput = async (file: string) => {
        inputs[file] ??= await hashFile(file);
      };
      await Promise.all(CONFIG_INPUTS.map(recordInput));
      await compile(directory, recordInput);
      // Read again rather than remembered: an input may have changed while it compiled.
      if (await isUnchanged(inputs, hashFile)) {
        // Published last and atomically: an entry without its manifest is never reused.
        const manifest = NodePath.join(directory, MANIFEST);
        await NodeFSP.writeFile(`${manifest}.tmp`, JSON.stringify(inputs));
        await NodeFSP.rename(`${manifest}.tmp`, manifest);
        return bundlesIn(directory);
      }
    } catch (cause) {
      await NodeFSP.rm(directory, { recursive: true, force: true });
      throw cause;
    }
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
  throw new Error("The ACP agent sources kept changing while their bundles were built.");
}

export async function setup(project: AcpAgentsGlobalSetupProject): Promise<void> {
  project.provide(ACP_AGENTS_PROVIDED_KEY, await buildAcpAgentBundles());
}
