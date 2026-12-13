import { afterEach, describe, expect, it } from "vite-plus/test";

import { getT } from "../i18n/index.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import {
  computeReportContentHash,
  computeSeatMetaFingerprint,
  formatSeatDisplayLabel,
  getCouncilCacheGeneration,
  isSeatResultSuperseded,
  patchCouncilScopeMemory,
  readCachedCouncilReport,
  readCouncilScopeMemory,
  resolveCouncilScopeKey,
  resolveRecordedSeatIndex,
  writeCachedCouncilReport,
} from "./councilSessionCache.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";

const T0_MS = Date.parse("2026-12-01T10:00:00.000Z");

function makeAgent(
  overrides: Partial<FleetAgentEntry> & { readonly key: string; readonly subagentId?: string },
): FleetAgentEntry {
  return {
    subagentId: overrides.subagentId ?? overrides.key,
    owningThreadId: "thread-cache",
    childThreadId: null,
    origin: "app_owned",
    waveId: "run-1:wave-1",
    waveOrder: 0,
    role: "reviewer",
    title: overrides.key,
    providerInstanceId: "codex",
    providerDriver: "codex",
    model: "gpt-6.2-sol",
    effort: null,
    status: "completed",
    phase: "completed",
    isActive: false,
    isFailed: false,
    isStopped: false,
    isPaused: false,
    pause: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    planProgress: null,
    workingSet: [],
    tokenUsage: null,
    toolCount: 0,
    pendingActions: [],
    pendingActionCount: 0,
    operatorPendingActions: [],
    operatorPendingActionCount: 0,
    failureSummary: null,
    failureClass: null,
    promptPreview: "Review",
    resultPreview: null,
    fullResult: null,
    turnItemId: "item-1",
    nativeSessionId: null,
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 1_000,
    completedAtMs: T0_MS + 1_000,
    ...overrides,
  };
}

describe("councilSessionCache", () => {
  afterEach(() => {
    useCockpitStore.getState().reset();
  });

  it("uses recorded seatIndex verbatim including 0 and returns null for unnumbered seats", () => {
    const t = getT("council");
    expect(resolveRecordedSeatIndex({ seatIndex: 0 })).toBe(0);
    expect(resolveRecordedSeatIndex({ seatIndex: 22 })).toBe(22);
    expect(resolveRecordedSeatIndex({})).toBeNull();
    expect(resolveRecordedSeatIndex({ seatIndex: -1 })).toBeNull();
    expect(resolveRecordedSeatIndex({ seatIndex: 1.5 })).toBeNull();
    expect(formatSeatDisplayLabel(0, "Alpha", t)).toBe("Seat 0 · Alpha");
    expect(formatSeatDisplayLabel(22, "Seat 22", t)).toBe("Seat 22");
    expect(formatSeatDisplayLabel(null, "Legacy reviewer", t)).toBe("Legacy reviewer");
  });

  it("keys scopes by exact durable wave or exact sorted pinned task IDs and stays stable during hydration", () => {
    const w1a = makeAgent({ key: "sub-a", subagentId: "sub-a", waveId: "wave-1", seatIndex: 0 });
    const w1b = makeAgent({ key: "sub-b", subagentId: "sub-b", waveId: "wave-1", seatIndex: 1 });
    const w2c = makeAgent({ key: "sub-c", subagentId: "sub-c", waveId: "wave-2", seatIndex: 0 });

    const waveScope = resolveCouncilScopeKey({
      threadId: "thread-1",
      candidateEntries: [w1a, w1b],
      allAgents: [w1a, w1b, w2c],
    });
    expect(waveScope?.key).toBe("wave:thread-1:wave-1");

    // Migrating entry.key from subagentId to childThreadId never changes wave or pinned scope keys.
    const w1aHydrated = { ...w1a, key: "child-thread-a", childThreadId: "child-thread-a" };
    const w2cHydrated = { ...w2c, key: "child-thread-c", childThreadId: "child-thread-c" };

    const crossBefore = resolveCouncilScopeKey({
      threadId: "thread-1",
      candidateEntries: [w2c, w1a],
      allAgents: [w1a, w1b, w2c],
    });
    const crossAfter = resolveCouncilScopeKey({
      threadId: "thread-1",
      candidateEntries: [w1aHydrated, w2cHydrated],
      allAgents: [w1aHydrated, w1b, w2cHydrated],
    });
    expect(crossBefore?.key).toBe("seats:thread-1:sub-a|sub-c");
    expect(crossAfter?.key).toBe(crossBefore?.key);

    // Partial subset of a single wave gets its own pinned-set key, distinct from the whole wave.
    const partial = resolveCouncilScopeKey({
      threadId: "thread-1",
      candidateEntries: [w1a],
      allAgents: [w1a, w1b],
    });
    expect(partial?.key).toBe("seats:thread-1:sub-a");

    // While explicit keys are still hydrating, return null so the scope never flips mid-load.
    expect(
      resolveCouncilScopeKey({
        threadId: "thread-1",
        candidateEntries: [w1a],
        allAgents: [w1a],
        unresolvedSeatKeys: ["sub-c"],
        isHydrating: true,
      }),
    ).toBeNull();
  });

  it("does not merge thread, wave, pinned or report IDs containing delimiters", () => {
    const scope = (threadId: string, waveId: string) =>
      resolveCouncilScopeKey({
        threadId,
        candidateEntries: [makeAgent({ key: "task", waveId })],
      })?.key;
    expect(scope("project", "nested:wave")).not.toBe(scope("project:nested", "wave"));
    const pinned = (first: string, second: string) =>
      resolveCouncilScopeKey({
        threadId: "project",
        candidateEntries: [
          makeAgent({ key: first, waveId: "a" }),
          makeAgent({ key: second, waveId: "b" }),
        ],
      })?.key;
    expect(pinned("x|y", "z")).not.toBe(pinned("x", "y|z"));
    writeCachedCouncilReport("project::nested", "seat", {
      turnItemId: "task",
      metaFp: "same",
      text: "right owner",
      review: undefined,
      structuredResult: null,
    });
    expect(readCachedCouncilReport("project", "nested::seat", "task", "same")).toBeNull();
  });

  it("reuses unchanged reports, retires superseded results, and bounds report and scope caches", () => {
    const agent = makeAgent({ key: "seat-1", turnItemId: "item-1", resultPreview: "v1" });
    const fp1 = computeSeatMetaFingerprint(agent);
    const written = writeCachedCouncilReport("thread-1", "seat-1", {
      turnItemId: "item-1",
      metaFp: fp1,
      text: "Report v1",
      review: undefined,
      structuredResult: null,
    });
    expect(written?.text).toBe("Report v1");
    expect(readCachedCouncilReport("thread-1", "seat-1", "item-1", fp1)?.text).toBe("Report v1");

    // Superseded result metadata immediately retires the old cached report.
    const fp2 = computeSeatMetaFingerprint({ ...agent, resultPreview: "v2" });
    expect(fp2).not.toBe(fp1);
    expect(readCachedCouncilReport("thread-1", "seat-1", "item-1", fp2)).toBeNull();
    expect(readCachedCouncilReport("thread-1", "seat-1", "item-1", fp1)).toBeNull();

    // Result superseding check distinguishes initial hydration from content change.
    const hash1 = computeReportContentHash("Report v1", undefined, null);
    const hash2 = computeReportContentHash("Report v2", undefined, null);
    expect(
      isSeatResultSuperseded(
        { metaFp: fp1, contentHash: null },
        { metaFp: fp1, contentHash: hash1 },
      ),
    ).toBe(false);
    expect(
      isSeatResultSuperseded(
        { metaFp: fp1, contentHash: hash1 },
        { metaFp: fp1, contentHash: hash2 },
      ),
    ).toBe(true);

    // Bounded report cache evicts oldest beyond 96 entries.
    for (let i = 0; i < 100; i += 1) {
      writeCachedCouncilReport("thread-cap", `seat-${i}`, {
        turnItemId: `item-${i}`,
        metaFp: "fp",
        text: `body-${i}`,
        review: undefined,
        structuredResult: null,
      });
    }
    expect(readCachedCouncilReport("thread-cap", "seat-0", "item-0", "fp")).toBeNull();
    expect(readCachedCouncilReport("thread-cap", "seat-99", "item-99", "fp")?.text).toBe("body-99");

    // Bounded scope cache evicts oldest beyond 32 entries.
    for (let i = 0; i < 36; i += 1) {
      patchCouncilScopeMemory(`wave:t:${i}`, { topicKey: `topic-${i}` });
    }
    expect(readCouncilScopeMemory("wave:t:0")).toBeNull();
    expect(readCouncilScopeMemory("wave:t:35")?.topicKey).toBe("topic-35");
  });

  it("invalidates cached reports and scope memory on auth reset and store reset, fencing stale writes", () => {
    useCockpitStore.setState({ authStatus: "authenticated" });
    const genBefore = getCouncilCacheGeneration();
    writeCachedCouncilReport("thread-auth", "seat-1", {
      turnItemId: "item-1",
      metaFp: "fp-1",
      text: "Secret review",
      review: undefined,
      structuredResult: null,
    });
    patchCouncilScopeMemory("wave:thread-auth:w1", { topicKey: "auth" });

    // Auth drop invalidates everything and advances cache generation.
    useCockpitStore.setState({ authStatus: "unauthenticated" });
    expect(getCouncilCacheGeneration()).toBeGreaterThan(genBefore);
    expect(readCachedCouncilReport("thread-auth", "seat-1", "item-1", "fp-1")).toBeNull();
    expect(readCouncilScopeMemory("wave:thread-auth:w1")).toBeNull();

    // Stale in-flight write captured before auth reset is rejected.
    expect(
      writeCachedCouncilReport(
        "thread-auth",
        "seat-1",
        {
          turnItemId: "item-1",
          metaFp: "fp-1",
          text: "Stale secret",
          review: undefined,
          structuredResult: null,
        },
        genBefore,
      ),
    ).toBeNull();
    expect(readCachedCouncilReport("thread-auth", "seat-1", "item-1", "fp-1")).toBeNull();
  });
});
