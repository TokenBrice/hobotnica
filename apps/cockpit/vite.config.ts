import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { sharedTestDefaults } from "@hobotnica/shared/testing/vitestDefaults";
import { testWorkerLimit } from "@hobotnica/shared/testing/workerLimit";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

const port = Number(process.env.PORT ?? 5833);
const configuredBackendPort = Number(process.env.HOBOTNICA_PORT ?? 13873);
const backendPort =
  Number.isInteger(configuredBackendPort) && configuredBackendPort > 0
    ? configuredBackendPort
    : 13873;
const backendHost = process.env.HOBOTNICA_HOST?.trim();
const proxyHost =
  backendHost === "::1" || backendHost === "::"
    ? "[::1]"
    : backendHost === "localhost"
      ? "localhost"
      : "127.0.0.1";
const proxyTarget = `http://${proxyHost}:${backendPort}`;

// Permanent cockpit-isolated suites need their own module graph: sanitizeHtml re-evaluation adds a
// stale DOMPurify hook to the shared singleton, and full App mounts plus tests with module mocks
// cannot share a worker. Every `*.isolated.test.*` file is isolated through the include pattern.
const ISOLATED_COCKPIT_TESTS = [
  // Re-evaluating sanitizeHtml.ts adds another DOMPurify hook to the shared singleton, and the stale
  // hook drops the media this file collects.
  "src/markdown/sanitizeHtml.test.ts",
  "src/App.test.tsx",
  "src/components/StreamColumn.test.tsx",
  "src/components/crashContainment.test.tsx",
  "src/components/streamingRenderPerformance.test.tsx",
  "src/components/synaptic/AttentionTriageView.test.tsx",
];

// Static audits over files and plain module data need no DOM, so they skip the jsdom and React setup.
const NODE_COCKPIT_TESTS = [
  "src/styles/cssAudit.test.ts",
  "src/i18n/catalog.test.ts",
  "src/components/SettingsModal.docs.test.ts",
];

const baseSetupFiles = [...sharedTestDefaults.setupFiles, "./src/testSetup.ts"];

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "vp build",
        cache: false,
      },
      // A local tsbuildinfo is leftover build state, not a typecheck input.
      typecheck: {
        command: "effect-tsgo tsrs --noEmit",
        cache: { input: [{ auto: true }, "!*.tsbuildinfo"] },
      },
    },
  },
  assetsInclude: ["**/*.wasm"],
  plugins: process.env.VITEST ? [react()] : [react(), tailwindcss()],
  resolve: {
    tsconfigPaths: true,
    dedupe: ["react", "react-dom"],
  },
  server: {
    host: "127.0.0.1",
    port: Number.isInteger(port) && port > 0 ? port : 5833,
    strictPort: true,
    proxy: {
      "/api": {
        target: proxyTarget,
        changeOrigin: false,
        ws: true,
      },
      "/ws": {
        target: proxyTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  css: {
    devSourcemap: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    manifest: true,
    sourcemap: true,
    rolldownOptions: {
      output: {
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  test: {
    ...sharedTestDefaults,
    ...testWorkerLimit(),
    environment: "jsdom",
    // `extends: true` concatenates setupFiles, so the root owns none and each project lists its chain.
    setupFiles: [],
    // Default to one shared jsdom and module graph per worker with per-file resets and leak guards;
    // only the isolated list and `*.isolated.test.*` suites keep their own module graph.
    projects: [
      {
        extends: true,
        test: {
          name: "cockpit-shared",
          include: ["src/**/*.test.{ts,tsx,mts,mjs,js,cjs}"],
          exclude: [
            ...ISOLATED_COCKPIT_TESTS,
            ...NODE_COCKPIT_TESTS,
            "src/**/*.isolated.test.{ts,tsx}",
          ],
          isolate: false,
          setupFiles: [...baseSetupFiles, "./src/testSharedSetup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "cockpit-isolated",
          include: ["src/**/*.isolated.test.{ts,tsx}", ...ISOLATED_COCKPIT_TESTS],
          isolate: true,
          setupFiles: baseSetupFiles,
        },
      },
      {
        extends: true,
        test: {
          name: "cockpit-node",
          include: NODE_COCKPIT_TESTS,
          environment: "node",
          isolate: false,
          setupFiles: [],
        },
      },
    ],
  },
});
