import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import * as NodeURL from "node:url";
import {
  COCKPIT_ALLOWED_SHARED_SOURCES,
  cockpitAllowedSharedSpecifiers,
} from "./scripts/lib/cockpitAllowedShared.ts";
import { sharedTestDefaults } from "./packages/shared/src/testing/vitestDefaults.ts";
import { testWorkerLimit } from "./packages/shared/src/testing/workerLimit.ts";

const TEST_EXCLUDE = [
  "**/.repos/**",
  "**/.t3/**",
  "**/.hobotnica/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/.{idea,git,cache,output,temp}/**",
  "agents/**",
  "audits/**",
  ".generated/**",
  "scripts/.e2e/**",
  "release/**",
  "apps/desktop/target/**",
];

const TEST_CONFIG_PACKAGES = ["apps/cockpit", "apps/server"];

const ROOT_ISOLATED_TESTS = [
  "packages/shared/src/observability.test.ts",
  "packages/shared/src/shell.test.ts",
  "packages/shared/src/testing/gitEnv.test.ts",
  "packages/shared/src/testing/providerEnv.test.ts",
  "packages/provider-acp/src/server/acpProcessTree.test.ts",
];

const isRepoRootTestRun = process.cwd() === import.meta.dirname;

const taskCacheConfig = {
  scripts: false,
};

export default defineConfig({
  run: {
    cache: taskCacheConfig,
    tasks: {
      "knip:check:all": {
        command: 'node -e ""',
        dependsOn: ["knip:check:static", "knip:check:production"],
        cache: false,
      },
    },
  },
  resolve: {
    alias: {
      "~": NodeURL.fileURLToPath(new URL("./apps/cockpit/src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    globalSetup: [
      NodeURL.fileURLToPath(
        new URL("./packages/provider-testing/src/globalSetupTemplateGitRepo.ts", import.meta.url),
      ),
    ],
    env: { VP_REMOTE_CACHE: "off", VP_REMOTE_CACHE_URL: "" },
    exclude: TEST_EXCLUDE,
    ...sharedTestDefaults,
    ...testWorkerLimit(),
    allowOnly: !process.env.CI,
    retry: 0,
    ...(isRepoRootTestRun
      ? {
          projects: [
            ...TEST_CONFIG_PACKAGES,
            {
              extends: true,
              test: {
                name: "root",
                isolate: false,
                exclude: [
                  ...TEST_EXCLUDE,
                  ...TEST_CONFIG_PACKAGES.map((dir) => `${dir}/**`),
                  ...ROOT_ISOLATED_TESTS,
                ],
              },
            },
            {
              extends: true,
              test: {
                name: "root-isolated",
                isolate: true,
                include: [...ROOT_ISOLATED_TESTS],
                exclude: TEST_EXCLUDE,
              },
            },
          ],
        }
      : {}),
  },
  staged: {
    "*": ["vp fmt --no-error-on-unmatched-pattern", "vp lint --no-error-on-unmatched-pattern"],
  },
  fmt: {
    ignorePatterns: [
      ".repos/**",
      "dist",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/*.graphql.ts",
      "packages/source-control-github/schema/**",
    ],
    sortPackageJson: {},
    overrides: [
      {
        files: [".devcontainer/devcontainer.json"],
        options: {
          trailingComma: "none",
        },
      },
    ],
  },
  lint: {
    ignorePatterns: [
      ".repos",
      ".repos/**",
      "dist",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/*.graphql.ts",
      "packages/source-control-github/schema/**",
    ],
    plugins: ["eslint", "oxc", "react", "unicorn", "typescript"],
    jsPlugins: ["./oxlint-plugin-hobotnica/index.ts"],
    categories: {
      correctness: "warn",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
      "eslint/no-control-regex": "off",
      "typescript/no-this-alias": "off",
      "unicorn/prefer-add-event-listener": "off",
      "unicorn/prefer-string-starts-ends-with": "off",
      "unicorn/prefer-set-has": "off",
      "unicorn/prefer-array-find": "off",
      "unicorn/no-new-array": "off",
      "unicorn/no-array-reverse": "off",
      "react/no-object-type-as-default-prop": "off",
      "react/jsx-no-constructed-context-values": "off",
      "react/memo-dependencies": "error",
      "react/purity": "error",
      "react/refs": "error",
      "react/exhaustive-effect-dependencies": "error",
      "react/set-state-in-effect": "error",
      "react/immutability": "error",
      "react/no-array-index-key": "error",
      "react/no-unstable-nested-components": "error",
      "react/static-components": "error",
      "react/capitalized-calls": "error",
      "typescript/no-extraneous-class": "error",
      "eslint/no-empty-pattern": "error",
      "eslint/no-new": "error",
      "unicorn/no-useless-spread": "error",
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "eslint/no-unsafe-optional-chaining": "error",
      "eslint/no-unneeded-ternary": "error",
      "unicorn/no-useless-fallback-in-spread": "error",
      "unicorn/require-module-specifiers": "error",
      "unicorn/no-array-sort": "off",
      "unicorn/consistent-function-scoping": "off",
      "oxc/no-map-spread": "off",
      "react-in-jsx-scope": "off",
      "react-hooks/exhaustive-deps": "off",
      "eslint/no-shadow": "off",
      "eslint/no-await-in-loop": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/consistent-return": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-duplicate-type-constituents": "off",
      "typescript/no-floating-promises": "off",
      "typescript/no-implied-eval": "off",
      "typescript/no-meaningless-void-operator": "off",
      "typescript/no-redundant-type-constituents": "off",
      "typescript/no-unnecessary-boolean-literal-compare": "off",
      "typescript/no-unnecessary-type-conversion": "off",
      "typescript/no-unnecessary-type-arguments": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unnecessary-type-parameters": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/await-thenable": "off",
      "typescript/require-array-sort-compare": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "hobotnica/no-global-process-runtime": "error",
      "hobotnica/no-inline-schema-compile": "error",
      "hobotnica/no-low-value-comments": "error",
      "hobotnica/no-manual-effect-runtime-in-tests": "error",
      "hobotnica/no-polling-loop-in-tests": "error",
      "hobotnica/no-raw-mcp-registration": "error",
      "hobotnica/no-real-time-wait-in-tests": "error",
      "hobotnica/no-test-in-loop": "error",
      "hobotnica/no-test-timeout-or-unreasoned-skip": "error",
      "hobotnica/no-unscoped-has": "error",
      "hobotnica/no-wall-clock-in-tests": "error",
      "hobotnica/namespace-node-imports": "error",
      "hobotnica/prefer-catch-tags": "error",
      "hobotnica/prefer-effect-fn": "error",
      "hobotnica/prefer-redacted-config": "error",
      "hobotnica/require-centered-scroll-gutter": "error",
      "hobotnica/require-suppression-reason": "error",
    },
    overrides: [
      {
        files: [
          "packages/**",
          "scripts/**",
          "apps/server/src/{persistence,provider,sourceControl}/**",
        ],
        rules: { "hobotnica/no-unbounded-retry": "error" },
      },
      {
        files: [
          "scripts/**",
          "packages/{contracts,shared,provider-acp,provider-acp-registry}/**",
          "apps/server/src/{orchestration-v2,persistence}/**",
        ],
        rules: { "hobotnica/require-error-cause": "error" },
      },
      {
        files: ["**/*.{test,spec,testkit}.{ts,tsx}", "**/testkit/**/*.{ts,tsx}"],
        excludeFiles: [
          "apps/server/src/preview/ServerBrowser.test.ts",
          "apps/server/src/preview/ServerBrowser.browser.test.ts",
        ],
        rules: { "hobotnica/no-mock-soup-in-tests": "error" },
      },
      {
        files: [
          "**/*.{test,spec,testkit}.{ts,tsx}",
          "**/{test,tests,testkit,testing,fixtures,integration}/**",
          "packages/provider-testing/**",
        ],
        rules: { "hobotnica/prefer-effect-fn": "off" },
      },
      {
        files: ["apps/**/src/**", "packages/**/src/**"],
        rules: { "hobotnica/no-dom-test-environment": "error" },
      },
      {
        files: ["packages/shared/src/HostProcess.ts"],
        rules: { "hobotnica/no-global-process-runtime": "off" },
      },
      {
        files: ["apps/server/src/mcp/McpHttpServer.ts"],
        rules: { "hobotnica/no-raw-mcp-registration": "off" },
      },
      {
        files: ["packages/source-control-*/src/shared/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "react",
                    "react/*",
                    "react-*",
                    "lucide-react",
                    "../server/*",
                    "../../server/*",
                    "../../../server/*",
                    "@hobotnica/source-control-*/server/*",
                  ],
                  message:
                    "Shared forge definitions load on the server and every client; keep UI and server code out.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/*/src/**", "packages/*/src/**"],
        excludeFiles: [
          "**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
          "**/testkit/**",
          "**/_generated/**",
        ],
        rules: { "hobotnica/no-em-dash-copy": "error" },
      },
      {
        files: ["apps/cockpit/src/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "effect",
                    "effect/**",
                    "@effect/**",
                    "@hobotnica/**",
                    "../**/packages/shared/**",
                    ...cockpitAllowedSharedSpecifiers.map((specifier) => `!${specifier}`),
                  ],
                  allowTypeImports: true,
                  message:
                    "Cockpit runtime imports from Effect and workspace packages require a verified pure shared subpath.",
                },
              ],
            },
          ],
        },
      },
      {
        files: COCKPIT_ALLOWED_SHARED_SOURCES.map((source) => `packages/shared/src/${source}`),
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "effect",
                    "effect/**",
                    "@effect/**",
                    "@hobotnica/**",
                    "node:*",
                    "node:*/**",
                    "./**",
                    "../**",
                    ...COCKPIT_ALLOWED_SHARED_SOURCES.map((source) => `!./${source}`),
                  ],
                  allowTypeImports: true,
                  message:
                    "Shared modules used by the cockpit run in the browser: at runtime they may import only each other, not Effect, Node, or other shared modules.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/cockpit/src/components/**"],
        // Existing aggregate views and components migrating independently keep their current subscriptions.
        excludeFiles: [
          "apps/cockpit/src/components/{AppStatusBanner,CommandPalette,FleetRail,GitHobotnicaDraftUI,LiveChildInspector,NewThreadDraft}.tsx",
          "apps/cockpit/src/components/synaptic/{AttentionTriageView,ConstellationView,CouncilLensPicker,NeuralGridView,SynapseExecutionStage,SynapticPlanStrip,SynapticWaveGraph}.tsx",
          "apps/cockpit/src/components/synaptic/constellation/ConstellationInspector.tsx",
          "**/*.{test,spec}.{ts,tsx}",
        ],
        rules: { "hobotnica/no-broad-shell-selector": "error" },
      },
      {
        files: ["apps/cockpit/src/**", "packages/*/src/**"],
        rules: { "hobotnica/no-unreasoned-state-sync": "error" },
      },
    ],
    options: {
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
      typeAware: false,
      typeCheck: false,
    },
  },
});
