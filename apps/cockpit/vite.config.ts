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
  plugins: [react(), tailwindcss()],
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
    include: ["src/**/*.test.{ts,tsx,mts,mjs,js,cjs}"],
    setupFiles: [...sharedTestDefaults.setupFiles, "./src/testSetup.ts"],
  },
});
