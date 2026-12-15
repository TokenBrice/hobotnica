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
  "src/components/AddProjectModal.test.tsx",
  "src/components/AgentPortrait.test.tsx",
  "src/components/AuthGate.test.tsx",
  "src/components/AuthTokenForm.test.tsx",
  "src/components/ChatPane.test.tsx",
  "src/components/CommandPalette.test.tsx",
  "src/components/Composer.test.tsx",
  "src/components/ComposerI18n.test.tsx",
  "src/components/ComposerPanes.test.tsx",
  "src/components/ComposerRoster.test.tsx",
  "src/components/ComposerSteering.test.tsx",
  "src/components/ContextMenu.test.tsx",
  "src/components/CouncilIdentity.test.tsx",
  "src/components/CouncilCompare.test.tsx",
  "src/components/DelegationWaveCard.test.tsx",
  "src/components/DelegationWaveCardRoster.test.tsx",
  "src/components/ElapsedTimer.test.tsx",
  "src/components/FleetRail.test.tsx",
  "src/components/GitHobotnicaHandoff.test.tsx",
  "src/components/HtmlRenderFrame.test.tsx",
  "src/components/HudSelect.test.tsx",
  "src/components/LimitedThreadStrip.test.tsx",
  "src/components/LiveChildInspector.test.tsx",
  "src/components/LocalMediaEmbed.test.tsx",
  "src/components/MarkdownContent.test.tsx",
  "src/components/ModelPicker.test.tsx",
  "src/components/ModelPickerPopover.test.tsx",
  "src/components/NavRail.test.tsx",
  "src/components/NavRailPlanReadout.test.tsx",
  "src/components/NavigationI18n.test.tsx",
  "src/components/NeedsYouTray.test.tsx",
  "src/components/NewThreadDraft.test.tsx",
  "src/components/PanelErrorBoundary.test.tsx",
  "src/components/ProjectsLocalization.test.tsx",
  "src/components/ProviderIcons.test.tsx",
  "src/components/PullRequestPill.test.tsx",
  "src/components/QueueTray.test.tsx",
  "src/components/QuotaMicroBars.test.tsx",
  "src/components/QuoteIntoDraft.test.tsx",
  "src/components/SettingsI18n.test.tsx",
  "src/components/SettingsModal.test.tsx",
  "src/components/SettingsModelVocabulary.test.tsx",
  "src/components/StreamHeader.test.tsx",
  "src/components/Timeline.test.tsx",
  "src/components/TimelineLocalization.test.tsx",
  "src/components/TimelineReadingDepth.test.tsx",
  "src/components/UnifiedDiffView.test.tsx",
  "src/components/VoiceControls.test.tsx",
  "src/components/WorktreeSetupStrip.test.tsx",
  "src/components/synaptic/CouncilVerdictMatrix.test.tsx",
  "src/components/synaptic/NeuralGridDiagnostics.test.tsx",
  "src/components/synaptic/NeuralGridView.i18n.test.tsx",
  "src/components/synaptic/NeuralGridView.test.tsx",
  "src/components/synaptic/RosterAlternatives.test.tsx",
  "src/components/synaptic/SynapseExecutionStage.test.tsx",
  "src/components/synaptic/SynapticDock.test.tsx",
  "src/components/synaptic/SynapticMeters.test.tsx",
  "src/components/synaptic/SynapticPlanStrip.test.tsx",
  "src/components/synaptic/SynapticShell.test.tsx",
  "src/components/synaptic/SynapticTopbar.test.tsx",
  "src/components/synaptic/ConstellationView.test.tsx",
  "src/components/synaptic/constellation/ConstellationField.test.tsx",
  "src/components/synaptic/constellation/ConstellationInspector.test.tsx",
  "src/components/useTimedFeedback.test.tsx",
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
          exclude: [...ISOLATED_TS_TESTS, "src/**/*.isolated.test.{ts,tsx}"],
          isolate: false,
          setupFiles: ["./src/testSharedSetup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "cockpit-isolated",
          include: [
            "src/**/*.test.{tsx,mts,mjs,js,cjs}",
            "src/**/*.isolated.test.{ts,tsx}",
            ...ISOLATED_TS_TESTS,
          ],
          exclude: SHARED_TSX_TESTS,
        },
      },
    ],
  },
});
