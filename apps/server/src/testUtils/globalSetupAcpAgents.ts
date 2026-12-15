// @effect-diagnostics nodeBuiltinImport:off -- Vitest global setup runs outside test Effect layers.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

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

/** Builds fresh mock and replay agent bundles in a unique temp directory for one test run. */
export async function buildAcpAgentBundles(): Promise<BundledAcpAgents> {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hobotnica-acp-agents-"));
  const scripts = NodePath.dirname(
    NodeURL.fileURLToPath(new URL("../../scripts/acp-mock-agent.ts", import.meta.url)),
  );
  try {
    const { build } = await import("vite-plus");
    await build({
      configFile: false,
      logLevel: "silent",
      root: scripts,
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir: directory,
        rollupOptions: {
          input: {
            mock: NodePath.join(scripts, "acp-mock-agent.ts"),
            replay: NodePath.join(scripts, "acp-replay-agent.ts"),
          },
          output: { format: "es", entryFileNames: "[name].mjs" },
        },
      },
    });
  } catch (cause) {
    await NodeFSP.rm(directory, { recursive: true, force: true });
    throw cause;
  }
  return {
    directory,
    mock: NodePath.join(directory, "mock.mjs"),
    replay: NodePath.join(directory, "replay.mjs"),
    compileCache: NodePath.join(directory, "compile-cache"),
  };
}

const activeDirectories = new Set<string>();

export async function setup(project: AcpAgentsGlobalSetupProject): Promise<void> {
  const bundles = await buildAcpAgentBundles();
  activeDirectories.add(bundles.directory);
  project.provide(ACP_AGENTS_PROVIDED_KEY, bundles);
}

export async function teardown(): Promise<void> {
  const directories = [...activeDirectories];
  activeDirectories.clear();
  await Promise.all(
    directories.map((directory) => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
}
