import { definePlugin } from "@oxlint/plugins";

import namespaceNodeImports from "./rules/namespace-node-imports.ts";
import noBroadShellSelector from "./rules/no-broad-shell-selector.ts";
import noDomTestEnvironment from "./rules/no-dom-test-environment.ts";
import noEmDashCopy from "./rules/no-em-dash-copy.ts";
import noGlobalProcessRuntime from "./rules/no-global-process-runtime.ts";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.ts";
import noLowValueComments from "./rules/no-low-value-comments.ts";
import noManualEffectRuntimeInTests from "./rules/no-manual-effect-runtime-in-tests.ts";
import noMockSoupInTests from "./rules/no-mock-soup-in-tests.ts";
import noPollingLoopInTests from "./rules/no-polling-loop-in-tests.ts";
import noRawMcpRegistration from "./rules/no-raw-mcp-registration.ts";
import noRealTimeWaitInTests from "./rules/no-real-time-wait-in-tests.ts";
import noTestInLoop from "./rules/no-test-in-loop.ts";
import noTestTimeoutOrUnreasonedSkip from "./rules/no-test-timeout-or-unreasoned-skip.ts";
import noUnboundedRetry from "./rules/no-unbounded-retry.ts";
import noUnreasonedStateSync from "./rules/no-unreasoned-state-sync.ts";
import noUnscopedHas from "./rules/no-unscoped-has.ts";
import noWallClockInTests from "./rules/no-wall-clock-in-tests.ts";
import preferCatchTags from "./rules/prefer-catch-tags.ts";
import preferEffectFn from "./rules/prefer-effect-fn.ts";
import preferRedactedConfig from "./rules/prefer-redacted-config.ts";
import requireCenteredScrollGutter from "./rules/require-centered-scroll-gutter.ts";
import requireErrorCause from "./rules/require-error-cause.ts";
import requireSuppressionReason from "./rules/require-suppression-reason.ts";

export default definePlugin({
  meta: {
    name: "hobotnica",
  },
  rules: {
    "namespace-node-imports": namespaceNodeImports,
    "no-broad-shell-selector": noBroadShellSelector,
    "no-dom-test-environment": noDomTestEnvironment,
    "no-em-dash-copy": noEmDashCopy,
    "no-global-process-runtime": noGlobalProcessRuntime,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-low-value-comments": noLowValueComments,
    "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests,
    "no-mock-soup-in-tests": noMockSoupInTests,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-raw-mcp-registration": noRawMcpRegistration,
    "no-real-time-wait-in-tests": noRealTimeWaitInTests,
    "no-test-in-loop": noTestInLoop,
    "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
    "no-unbounded-retry": noUnboundedRetry,
    "no-unreasoned-state-sync": noUnreasonedStateSync,
    "no-unscoped-has": noUnscopedHas,
    "no-wall-clock-in-tests": noWallClockInTests,
    "prefer-catch-tags": preferCatchTags,
    "prefer-effect-fn": preferEffectFn,
    "prefer-redacted-config": preferRedactedConfig,
    "require-centered-scroll-gutter": requireCenteredScrollGutter,
    "require-error-cause": requireErrorCause,
    "require-suppression-reason": requireSuppressionReason,
  },
});
