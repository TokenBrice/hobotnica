import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { sourceText } from "../../i18n/index.ts";
import type { GridSource } from "./gridWorkload.ts";
import {
  assessProviderCapacity,
  evaluateWindowPace,
  instanceCaptionOf,
  isWindowLowAt,
  meshHealthOf,
  operationalDetailOf,
  providerHealthDetailOf,
  resolveProviderRemediation,
  secondaryQuotaPoolOf,
  summarizeProviderClock,
  tightestReportedWindow,
} from "./providerCapacity.ts";

const T0 = "2026-04-01T10:00:00.000Z";
const T0_MS = Date.parse(T0);

function makeProvider(overrides: Partial<WireProviderStatus> = {}): WireProviderStatus {
  return {
    provider: "claudeAgent",
    driver: "claudeAgent",
    instanceId: "claude-main",
    displayName: "Claude",
    enabled: true,
    installed: true,
    availability: "available",
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    version: "1.0.0",
    ...overrides,
  } as WireProviderStatus;
}

function makeSource(overrides: Partial<GridSource> = {}): GridSource {
  return {
    key: "instance:claude-main",
    kind: "instance",
    provider: makeProvider(),
    instanceId: "claude-main",
    label: "Claude",
    colorVar: "var(--accent-brand)",
    ...overrides,
  };
}

describe("providerCapacity", () => {
  it("classifies detailed and mesh health consistently", () => {
    expect(providerHealthDetailOf(makeProvider())).toBe("ok");
    expect(meshHealthOf(makeProvider())).toBe("ok");

    expect(providerHealthDetailOf(makeProvider({ enabled: false }))).toBe("disabled");
    expect(meshHealthOf(makeProvider({ enabled: false }))).toBe("unavailable");

    expect(providerHealthDetailOf(makeProvider({ installed: false }))).toBe("not-installed");
    expect(providerHealthDetailOf(makeProvider({ availability: "unavailable" }))).toBe(
      "unavailable",
    );
    expect(providerHealthDetailOf(makeProvider({ status: "error" }))).toBe("error");
    expect(providerHealthDetailOf(makeProvider({ auth: { status: "unauthenticated" } }))).toBe(
      "unauthenticated",
    );
    expect(meshHealthOf(makeProvider({ auth: { status: "unauthenticated" } }))).toBe("auth");
  });

  it("assesses prepaid DeepSeek balances, probe failures, and freshness", () => {
    const empty = makeProvider({
      driver: "deepseek",
      instanceId: "deepseek-main",
      dashboardBalance: {
        currency: "USD",
        balance: 0,
        checkedAt: T0,
        lastProbeFailed: false,
      },
    });
    const emptyAssessment = assessProviderCapacity(
      { provider: empty },
      T0_MS + 60_000,
      "connected",
    );
    expect(emptyAssessment.isPrepaid).toBe(true);
    expect(emptyAssessment.capacityAlert).toBe("balance-empty");
    expect(emptyAssessment.isExhausted).toBe(true);
    expect(emptyAssessment.isApplicableExhausted).toBe(true);
    expect(emptyAssessment.allowanceBucket).toBe("exhausted");
    expect(emptyAssessment.primaryNextStep).toBe("connections");

    const probeFailed = makeProvider({
      driver: "deepseek",
      instanceId: "deepseek-main",
      dashboardBalance: {
        currency: "USD",
        balance: 12.5,
        checkedAt: T0,
        lastProbeFailed: true,
      },
    });
    const probeAssessment = assessProviderCapacity(
      { provider: probeFailed },
      T0_MS + 60_000,
      "connected",
    );
    expect(probeAssessment.capacityAlert).toBe("probe-failed");
    expect(probeAssessment.allowanceBucket).toBe("refresh-failed");
    expect(probeAssessment.hasRefreshFailure).toBe(true);
    expect(probeAssessment.stale).toBe(true);

    const aged = makeProvider({
      driver: "deepseek",
      instanceId: "deepseek-main",
      dashboardBalance: {
        currency: "USD",
        balance: 12.5,
        checkedAt: T0,
        lastProbeFailed: false,
      },
    });
    const agedAssessment = assessProviderCapacity(
      { provider: aged },
      T0_MS + 7 * 3_600_000,
      "connected",
    );
    expect(agedAssessment.freshness).toBe("aged");
    expect(agedAssessment.capacityAlert).toBe("stale");
    expect(agedAssessment.ledTone).toBe("warn");
  });

  it("assesses quota-window providers for exhausted, low, stale, and refresh-failed states", () => {
    const lowProvider = makeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "session",
            kind: "session",
            label: "5h",
            usedPercent: 92,
            resetsAt: "2026-04-01T15:00:00.000Z",
          },
        ],
      },
    });
    const low = assessProviderCapacity({ provider: lowProvider }, T0_MS + 60_000, "connected");
    expect(low.capacityAlert).toBe("low");
    expect(low.isExhausted).toBe(false);
    expect(low.primaryNextStep).toBe("limits");
    expect(low.tightestWindow?.remainingPercent).toBe(8);

    const disconnected = assessProviderCapacity(
      { provider: lowProvider },
      T0_MS + 60_000,
      "reconnecting",
    );
    expect(disconnected.freshness).toBe("disconnected");
    expect(disconnected.capacityAlert).toBe("stale");
    expect(disconnected.primaryNextStep).toBe("connections");

    const exhaustedProvider = makeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "session",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            resetsAt: "2026-04-01T15:00:00.000Z",
          },
        ],
      },
    });
    const exhausted = assessProviderCapacity(
      { provider: exhaustedProvider },
      T0_MS + 60_000,
      "connected",
    );
    expect(exhausted.capacityAlert).toBe("exhausted");
    expect(exhausted.isExhausted).toBe(true);
    expect(exhausted.allowanceBucket).toBe("exhausted");
  });

  it("resolves remediation advice, captions, operational details, tightest windows, and clock summary", () => {
    const p1 = makeProvider({ instanceId: "claude-a", displayName: "Claude Work" });
    const p2 = makeProvider({ instanceId: "claude-b", displayName: "Claude Personal" });
    expect(instanceCaptionOf(p1, [p1, p2])).toBe("claude-a · claudeAgent");

    const authProvider = makeProvider({
      auth: { status: "unauthenticated" },
      message: "Token expired",
    });
    expect(operationalDetailOf({ provider: authProvider }, sourceText)).toBe(
      "Not authenticated · Token expired",
    );

    const authAssessment = assessProviderCapacity({ provider: authProvider }, T0_MS, "connected");
    expect(
      resolveProviderRemediation({
        source: makeSource({ provider: authProvider }),
        assessment: authAssessment,
        t: sourceText,
      })?.kind,
    ).toBe("auth");

    expect(
      resolveProviderRemediation({
        source: makeSource({ kind: "missing", instanceId: "ghost", provider: null }),
        assessment: null,
        t: sourceText,
      })?.kind,
    ).toBe("missing");

    expect(
      tightestReportedWindow([
        {
          id: "w1",
          kind: "session",
          label: "5h",
          shortLabel: "5h",
          remainingPercent: 20,
          usedPercent: 80,
          resetsAt: null,
          resetsInMs: null,
          resetCountdown: null,
          elapsedRatio: null,
          paceTickRatio: null,
          isBehindPace: false,
          isLowRemaining: false,
          isWarning: false,
        },
        {
          id: "w2",
          kind: "weekly",
          label: "7d",
          shortLabel: "7d",
          remainingPercent: 20,
          usedPercent: 80,
          resetsAt: null,
          resetsInMs: null,
          resetCountdown: null,
          elapsedRatio: null,
          paceTickRatio: null,
          isBehindPace: false,
          isLowRemaining: false,
          isWarning: true,
        },
      ])?.id,
    ).toBe("w2");

    const clock = summarizeProviderClock([
      {
        provider: p1,
        quota: assessProviderCapacity(
          {
            provider: makeProvider({
              usageLimits: {
                checkedAt: T0,
                windows: [
                  {
                    id: "session",
                    kind: "session",
                    label: "5h",
                    usedPercent: 10,
                    resetsAt: "2026-04-01T15:00:00.000Z",
                  },
                ],
              },
            }),
          },
          T0_MS,
          "connected",
        ).quota,
      },
    ]);
    expect(clock).toEqual({ newestCheckedAt: T0, hasResetCountdown: true });
  });

  it("computes live pace ticks against window reset timing and extracts Antigravity dual pools", () => {
    // 5h window: 2h remaining -> 40% expected remaining; 25% actual remaining -> behind pace.
    const behind = evaluateWindowPace(
      {
        id: "5h",
        kind: "session",
        label: "5h",
        shortLabel: "5h",
        remainingPercent: 25,
        usedPercent: 75,
        resetsAt: new Date(T0_MS + 2 * 3_600_000).toISOString(),
        resetsInMs: 2 * 3_600_000,
        resetCountdown: "2h",
        elapsedRatio: 0.6,
        paceTickRatio: 0.4,
        isBehindPace: true,
        isLowRemaining: false,
        isWarning: true,
      },
      T0_MS,
    );
    expect(behind).toEqual({ paceTickPercent: 40, isBehindPace: true });

    // Advancing clock by 1h leaves 1h (20% expected remaining); 25% remaining is now ahead of pace.
    const ahead = evaluateWindowPace(
      {
        id: "5h",
        kind: "session",
        label: "5h",
        shortLabel: "5h",
        remainingPercent: 25,
        usedPercent: 75,
        resetsAt: new Date(T0_MS + 2 * 3_600_000).toISOString(),
        resetsInMs: 2 * 3_600_000,
        resetCountdown: "2h",
        elapsedRatio: 0.6,
        paceTickRatio: 0.4,
        isBehindPace: true,
        isLowRemaining: false,
        isWarning: true,
      },
      T0_MS + 3_600_000,
    );
    expect(ahead).toEqual({ paceTickPercent: 20, isBehindPace: false });

    // Once resetsAt <= now, expired pace ticks clear instead of falling back to stale sample pace.
    const expiredWindow = {
      id: "5h",
      kind: "session" as const,
      label: "5h",
      shortLabel: "5h",
      remainingPercent: 25,
      usedPercent: 75,
      resetsAt: new Date(T0_MS + 2 * 3_600_000).toISOString(),
      resetsInMs: 2 * 3_600_000,
      resetCountdown: "2h",
      elapsedRatio: 0.6,
      paceTickRatio: 0.4,
      isBehindPace: true,
      isLowRemaining: false,
      isWarning: true,
    };
    expect(evaluateWindowPace(expiredWindow, T0_MS + 2 * 3_600_000)).toEqual({
      paceTickPercent: null,
      isBehindPace: false,
    });
    expect(evaluateWindowPace(expiredWindow, T0_MS + 3 * 3_600_000)).toEqual({
      paceTickPercent: null,
      isBehindPace: false,
    });
    // Pace alone above 20% never triggers low quota; low quota fires strictly at <=20% and clears on expiry.
    expect(isWindowLowAt(expiredWindow, T0_MS)).toBe(false);
    const lowWindow = {
      ...expiredWindow,
      remainingPercent: 20,
      usedPercent: 80,
      isLowRemaining: true,
    };
    const justAboveThreshold = {
      ...expiredWindow,
      remainingPercent: 21,
      usedPercent: 79,
      isLowRemaining: false,
    };
    expect(isWindowLowAt(justAboveThreshold, T0_MS)).toBe(false);
    expect(isWindowLowAt(lowWindow, T0_MS)).toBe(true);
    expect(isWindowLowAt(lowWindow, T0_MS + 2 * 3_600_000)).toBe(false);
    expect(isWindowLowAt(lowWindow, T0_MS + 3 * 3_600_000)).toBe(false);

    const ag = makeProvider({
      driver: "antigravity",
      instanceId: "antigravity",
      dashboardUsageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini 5h",
            usedPercent: 18,
            windowDurationMins: 300,
          },
          {
            id: "third-party-weekly",
            kind: "weekly",
            label: "Claude/GPT weekly",
            usedPercent: 36,
            windowDurationMins: 10080,
          },
        ],
      },
    });
    const assessment = assessProviderCapacity({ provider: ag }, T0_MS, "connected");
    const secondary = secondaryQuotaPoolOf(ag, assessment.quota);
    expect(secondary?.family).toBe("Claude/GPT");
    expect(secondary?.tightest.remainingPercent).toBe(64);
  });
});
