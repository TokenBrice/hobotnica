import type { WireRunLedgerRollup } from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { deriveWaveDisplayLabel, formatWaveLabel } from "./fleetWaveLabel.ts";
import { formatRunLedger } from "./subagentFormat.ts";

const LEDGER: WireRunLedgerRollup = {
  runs: 5,
  wallMs: 9_400,
  turnCount: null,
  inputTokens: 800,
  cachedInputTokens: null,
  outputTokens: 100,
  usageStatus: "partial",
  pausedCount: 2,
  ackRuns: 0,
};

describe("fleet labels across interface languages", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("translates generated wave labels but leaves roster and agent-provided names as data", async () => {
    const generic = { label: "Wave 3", waveNumber: 3, agents: [] };
    const roster = { label: "Wave 4", rosterName: "Wave 4", waveNumber: 4, agents: [] };
    const named = { label: "Night shift", rosterName: "Night shift", waveNumber: 5, agents: [] };

    await setLanguage("sr-Cyrl");
    expect(formatWaveLabel(generic)).toBe("Талас 3");
    expect(deriveWaveDisplayLabel(generic)).toBe("Талас 3");
    expect(formatWaveLabel(named)).toBe("Night shift");
    expect(deriveWaveDisplayLabel(named)).toBe("Night shift");
    // A roster literally named like a generated label still reads as the reducer's label.
    expect(deriveWaveDisplayLabel(roster)).toBe("Талас 4");
    expect(formatRunLedger(LEDGER)).toBe("5 покретања · 9s · 900 токена (делимично) · 2 паузирана");

    await setLanguage("en");
    expect(formatWaveLabel(generic)).toBe("Wave 3");
    expect(deriveWaveDisplayLabel(generic)).toBe("Wave 3");
    expect(formatRunLedger(LEDGER)).toBe("5 runs · 9s · 900 tok (partial) · 2 paused");
  });
});
