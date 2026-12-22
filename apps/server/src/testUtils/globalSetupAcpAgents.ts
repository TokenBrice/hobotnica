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
// Module resolution and the build options depend on these, but the bundler does not list them.
const CONFIG_INPUTS = [
  import.meta.filename,
  ...[
    "pnpm-lock.yaml",
    "apps/server/package.json",
    "packages/effect-acp/package.json",
    "packages/shared/package.json",
  ].map((file) => NodePath.join(REPO_ROOT, file)),
];

type Inputs = Readonly<Record<string, string>>;

const hashInputs = async (files: Iterable<string>): Promise<Inputs> =>
  Object.fromEntries(
    await Promise.all(
      [...new Set(files)]
        .toSorted()
        .map(
          async (file) => [file, NodeCrypto.hash("sha256", await NodeFSP.readFile(file))] as const,
        ),
    ),
  );

const isCurrent = async (directory: string) => {
  try {
    const inputs: Inputs = JSON.parse(
      await NodeFSP.readFile(NodePath.join(directory, MANIFEST), "utf8"),
    );
    const current = await hashInputs(Object.keys(inputs));
    return Object.entries(inputs).every(([file, hash]) => current[file] === hash);
  } catch {
    // An unfinished build, or an input that no longer exists.
    return false;
  }
};

const bundlesIn = (directory: string): BundledAcpAgents => ({
  directory,
  mock: NodePath.join(directory, "mock.mjs"),
  replay: NodePath.join(directory, "replay.mjs"),
  compileCache: NodePath.join(directory, "compile-cache"),
});

/** Builds the mock and replay agent bundles, or reuses a cached build of the same input files. */
export async function buildAcpAgentBundles(cacheRoot = CACHE_ROOT): Promise<BundledAcpAgents> {
  await NodeFSP.mkdir(cacheRoot, { recursive: true });
  const entries = (await NodeFSP.readdir(cacheRoot)).map((name) => NodePath.join(cacheRoot, name));
  const now = new Date();
  for (const entry of entries) {
    if (!(await isCurrent(entry))) continue;
    await NodeFSP.utimes(entry, now, now);
    return bundlesIn(entry);
  }
  // Another run may still use an outdated entry, so only drop those no run has picked for a day.
  for (const entry of entries) {
    const stat = await NodeFSP.stat(entry).catch(() => undefined);
    if (stat !== undefined && now.getTime() - stat.mtimeMs > UNUSED_ENTRY_MS) {
      await NodeFSP.rm(entry, { recursive: true, force: true });
    }
  }

  const directory = await NodeFSP.mkdtemp(NodePath.join(cacheRoot, "build-"));
  try {
    const modules: Array<string> = [];
    const { build } = await import("vite-plus");
    await build({
      configFile: false,
      logLevel: "silent",
      root: SCRIPTS,
      ssr: { noExternal: true },
      plugins: [
        {
          name: "hobotnica:acp-agent-inputs",
          buildEnd() {
            for (const id of this.getModuleIds()) {
              const file = id.split("?", 1)[0]!;
              if (NodePath.isAbsolute(file)) modules.push(file);
            }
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
    // Written last: an entry without its manifest is never reused.
    await NodeFSP.writeFile(
      NodePath.join(directory, MANIFEST),
      JSON.stringify(await hashInputs([...CONFIG_INPUTS, ...modules])),
    );
  } catch (cause) {
    await NodeFSP.rm(directory, { recursive: true, force: true });
    throw cause;
  }
  return bundlesIn(directory);
}

export async function setup(project: AcpAgentsGlobalSetupProject): Promise<void> {
  project.provide(ACP_AGENTS_PROVIDED_KEY, await buildAcpAgentBundles());
}
