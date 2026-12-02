// @effect-diagnostics nodeBuiltinImport:off - read by Vitest config files, outside any Effect runtime.
import * as NodeURL from "node:url";
import type { TestUserConfig } from "vite-plus/test/config";

const setupFile = (name: string) => NodeURL.fileURLToPath(new URL(name, import.meta.url));

/**
 * Leaf test options every Vitest project shares. Package configs spread these instead of importing
 * the root config, which would pull in its `projects` list and files outside their tsconfig.
 */
export const sharedTestDefaults = {
  hookTimeout: 60_000,
  testTimeout: 60_000,
  fakeTimers: {
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "Date",
      "performance",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
    ],
  },
  setupFiles: [
    setupFile("./longTempDir.ts"),
    setupFile("./providerEnv.ts"),
    setupFile("./gitEnv.ts"),
  ],
} satisfies TestUserConfig;
