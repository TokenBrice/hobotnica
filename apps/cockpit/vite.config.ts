import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { sharedTestDefaults } from "@hobotnica/shared/testing/vitestDefaults";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

const port = Number(process.env.PORT ?? 5833);
const configuredBackendPort = Number(process.env.HOBOTNICA_PORT ?? 13873);
const backendPort =
  Number.isInteger(configuredBackendPort) && configuredBackendPort > 0
    ? configuredBackendPort
    : 13873;
const proxyTarget = `http://127.0.0.1:${backendPort}`;

// Re-evaluating sanitizeHtml.ts adds another DOMPurify hook to the shared singleton, and the stale
// hook drops the media this file collects.
const ISOLATED_TS_TESTS = ["src/markdown/sanitizeHtml.test.ts"];

// TSX suites migrated to the shared project one phase at a time.
const SHARED_TSX_TESTS = [
  "src/state/sharedClock.test.tsx",
  "src/state/useElementSize.test.tsx",
  "src/state/useFollowBottom.test.tsx",
];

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
    environment: "jsdom",
    setupFiles: [...sharedTestDefaults.setupFiles, "./src/testSetup.ts"],
    // Non-JSX tests share one jsdom and module graph per worker; component tests keep their own.
    projects: [
      {
        extends: true,
        test: {
          name: "cockpit-shared",
          include: ["src/**/*.test.ts", ...SHARED_TSX_TESTS],
          exclude: ISOLATED_TS_TESTS,
          isolate: false,
          setupFiles: ["./src/testSharedSetup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "cockpit-isolated",
          include: ["src/**/*.test.{tsx,mts,mjs,js,cjs}", ...ISOLATED_TS_TESTS],
          exclude: SHARED_TSX_TESTS,
        },
      },
    ],
  },
});
