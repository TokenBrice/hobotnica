import "vite-plus/test/config";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- tsdown needs the asset path when it reads this config.
import * as NodePath from "node:path";
import { defineConfig, mergeConfig, parseSync } from "vite-plus";

import baseConfig from "../../vite.config.ts";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version.ts";
import packageJson from "./package.json" with { type: "json" };
import { PARALLEL_SERVER_TESTS, SERIAL_SERVER_TESTS } from "./src/testUtils/parallelServerTests.ts";
import {
  SERVER_BROWSER_TEST_GLOB,
  SERVER_CI_EXCLUDES,
  SERVER_TRANSFER_BUDGET_TEST,
} from "./src/testUtils/serverCiExcludes.ts";
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";

import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../scripts/lib/cli-external-packages.ts";

export { shouldBundleCliDependency };

const serverManifestPath = NodePath.join(import.meta.dirname, "package.json");
// The desktop packager passes APP_VERSION; it can equal the manifest at a commit tagged otherwise.
const buildVersion =
  process.env.APP_VERSION?.trim() ||
  resolveTaggedSourceVersion(NodePath.join(import.meta.dirname, "../.."), packageJson.version);
const cliBuildChannel = /^[^-+]+-(?:nightly|preview)\./.test(buildVersion) ? "nightly" : "latest";
const TELEMETRY_CHANNELS = ["stable", "nightly", "preview", "dev"];
const telemetryChannel = process.env.HOBOTNICA_TELEMETRY_CHANNEL?.trim() || "dev";
if (!TELEMETRY_CHANNELS.includes(telemetryChannel)) {
  throw new Error(
    `HOBOTNICA_TELEMETRY_CHANNEL must be one of ${TELEMETRY_CHANNELS.join(", ")}, got "${telemetryChannel}".`,
  );
}

// The root config's `projects` route repo-root runs to package configs,
// including this one. Inheriting that list would recursively include this config.
const { projects: _rootTestProjects, ...baseTestConfig } = baseConfig.test ?? {};
// Workspace cache configuration is invalid on a package config.
const { run: _rootRunConfig, ...basePackageConfig } = baseConfig;

export default mergeConfig(
  { ...basePackageConfig, test: baseTestConfig },
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@hobotnica/cockpit#build"],
          cache: false,
        },
        // A local tsbuildinfo is leftover build state, not a typecheck input.
        typecheck: {
          command: "effect-tsgo tsrs --noEmit",
          cache: { input: [{ auto: true }, "!*.tsbuildinfo"] },
        },
      },
    },
    pack: {
      plugins: [
        {
          // Every server module reads its version from this manifest import.
          name: "hobotnica:build-version",
          load(id) {
            if (NodePath.resolve(id) !== serverManifestPath) return;
            return {
              code: JSON.stringify({ ...packageJson, version: buildVersion }),
              moduleType: "json",
            };
          },
        },
        {
          // Rolldown's ASCII charset leaves legal comments verbatim. Only edit parsed comments.
          name: "hobotnica:ascii-comments",
          renderChunk(code, chunk, _options, meta) {
            if (!/\P{ASCII}/u.test(code)) return;
            const { magicString } = meta;
            if (!magicString) throw new Error("ASCII comments require nativeMagicString");
            for (const { start, end } of parseSync(chunk.fileName, code).comments) {
              const comment = code.slice(start, end);
              const escaped = comment
                .replace(/[\u2028\u2029]/g, "\n")
                .replace(
                  /[\u0080-\uffff]/g,
                  (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
                );
              if (comment !== escaped) magicString.overwrite(start, end, escaped);
            }
            if (!magicString.hasChanged()) return;
            return {
              code: magicString.toString(),
              map: magicString.generateMap({ source: chunk.fileName, hires: true }).toString(),
            };
          },
        },
      ],
      inputOptions: { experimental: { nativeMagicString: true } },
      entry: ["src/bin.ts", "src/claude-history-worker.ts", "src/process-launcher.ts"],
      outDir: "dist",
      sourcemap: true,
      // V8 keeps every loaded module's source resident.
      minify: true,
      clean: true,
      outputOptions: {
        // One non-ASCII character makes V8 store a chunk's whole source as UTF-16.
        charset: "ascii",
        // outboundHttp.ts compares `constructor.name`.
        keepNames: true,
      },
      // jsonc-parser's UMD main requires its own files at runtime, which the bundle cannot follow.
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
      deps: {
        // alwaysBundle=false has no opinion; neverBundle must retain transitive native acceleration.
        alwaysBundle: shouldBundleCliDependency,
        neverBundle: isExternalCliDependency,
        onlyBundle: false,
      },
      banner: {
        js: "#!/usr/bin/env node\n",
      },
      define: {
        __HOBOTNICA_BUILD_CHANNEL__: JSON.stringify(cliBuildChannel),
        __HOBOTNICA_TELEMETRY_CHANNEL__: JSON.stringify(telemetryChannel),
      },
    },
    test: {
      sequence: { sequencer: WeightedShardSequencer },
      setupFiles: ["./src/testUtils/gitConfig.setup.ts"],
      globalSetup: [
        "./src/testUtils/globalSetupAcpAgents.ts",
        "./src/testUtils/globalSetupSqliteTemplate.ts",
        "../../packages/provider-testing/src/globalSetupTemplateGitRepo.ts",
      ],
      hookTimeout: 120_000,
      testTimeout: 120_000,
      projects: [
        {
          test: {
            name: "parallel",
            include: [...PARALLEL_SERVER_TESTS],
            exclude: [...SERVER_CI_EXCLUDES],
            pool: "forks",
            isolate: false,
            fileParallelism: true,
            maxWorkers: 4,
            sequence: { groupOrder: 1 },
          },
        },
        {
          test: {
            name: "isolated",
            exclude: [...PARALLEL_SERVER_TESTS, ...SERIAL_SERVER_TESTS, ...SERVER_CI_EXCLUDES],
            pool: "forks",
            isolate: true,
            fileParallelism: true,
            maxWorkers: 4,
            sequence: { groupOrder: 1 },
          },
        },
        {
          test: {
            name: "serial",
            include:
              SERIAL_SERVER_TESTS.length > 0
                ? [...SERIAL_SERVER_TESTS]
                : ["__no_serial_server_tests__"],
            exclude: [...SERVER_CI_EXCLUDES],
            pool: "forks",
            isolate: true,
            fileParallelism: false,
            sequence: { groupOrder: 2 },
          },
        },
        {
          test: {
            name: "browser",
            include: [SERVER_BROWSER_TEST_GLOB],
            pool: "forks",
            isolate: true,
            fileParallelism: false,
            sequence: { groupOrder: 2 },
          },
        },
        {
          test: {
            name: "transfer",
            include: [SERVER_TRANSFER_BUDGET_TEST],
            pool: "forks",
            isolate: true,
            fileParallelism: false,
            sequence: { groupOrder: 2 },
          },
        },
      ],
    },
  }),
);
