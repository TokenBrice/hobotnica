import {
  CodexSettings,
  DEFAULT_VOICE_SHORTCUT as CONTRACT_DEFAULT_VOICE_SHORTCUT,
  MAX_DELEGATION_GUIDANCE_LENGTH as CONTRACT_MAX_DELEGATION_GUIDANCE_LENGTH,
  MAX_EACH_WAKE_SEATS as CONTRACT_MAX_EACH_WAKE_SEATS,
  MAX_WAVE_SEATS as CONTRACT_MAX_WAVE_SEATS,
  ProviderInstanceId,
  ServerSettings,
  SidebarAutoSettleAfterDays,
  VOICE_DICTIONARY_MAX_ALIASES as CONTRACT_VOICE_DICTIONARY_MAX_ALIASES,
  VOICE_DICTIONARY_MAX_ENTRIES as CONTRACT_VOICE_DICTIONARY_MAX_ENTRIES,
  VOICE_DICTIONARY_MAX_TERM_LENGTH as CONTRACT_VOICE_DICTIONARY_MAX_TERM_LENGTH,
  VoiceDictionary,
} from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_VOICE_SHORTCUT,
  EFFORT_OPTION_IDS,
  EFFORT_OPTION_ID_ORDER,
  MAX_CONCURRENT_DELEGATED_SESSIONS,
  MAX_DELEGATION_GUIDANCE_LENGTH,
  MAX_EACH_WAKE_SEATS,
  MAX_FAILOVER_CHAIN_LAYERS,
  MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  MAX_WAVE_SEATS,
  MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  VOICE_DICTIONARY_MAX_ALIASES,
  VOICE_DICTIONARY_MAX_ENTRIES,
  VOICE_DICTIONARY_MAX_TERM_LENGTH,
} from "./wireConstants.ts";

describe("wireConstants parity with @hobotnica/contracts", () => {
  it("keeps EFFORT_OPTION_IDS in lockstep with EFFORT_OPTION_ID_ORDER", () => {
    expect(EFFORT_OPTION_IDS.size).toBe(EFFORT_OPTION_ID_ORDER.length);
    for (const optionId of EFFORT_OPTION_ID_ORDER) {
      expect(EFFORT_OPTION_IDS.has(optionId), optionId).toBe(true);
    }
  });

  it("matches exported @hobotnica/contracts limits and voice shortcut defaults", () => {
    expect(MAX_DELEGATION_GUIDANCE_LENGTH).toBe(CONTRACT_MAX_DELEGATION_GUIDANCE_LENGTH);
    expect(MAX_WAVE_SEATS).toBe(CONTRACT_MAX_WAVE_SEATS);
    expect(MAX_EACH_WAKE_SEATS).toBe(CONTRACT_MAX_EACH_WAKE_SEATS);
    expect(VOICE_DICTIONARY_MAX_ENTRIES).toBe(CONTRACT_VOICE_DICTIONARY_MAX_ENTRIES);
    expect(VOICE_DICTIONARY_MAX_ALIASES).toBe(CONTRACT_VOICE_DICTIONARY_MAX_ALIASES);
    expect(VOICE_DICTIONARY_MAX_TERM_LENGTH).toBe(CONTRACT_VOICE_DICTIONARY_MAX_TERM_LENGTH);
    expect(DEFAULT_VOICE_SHORTCUT).toEqual(CONTRACT_DEFAULT_VOICE_SHORTCUT);
  });

  it("matches schema-enforced settings limits", () => {
    const isAutoSettleDays = Schema.is(SidebarAutoSettleAfterDays);
    expect(isAutoSettleDays(MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS - 1)).toBe(false);
    expect(isAutoSettleDays(MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS)).toBe(true);
    expect(isAutoSettleDays(MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS)).toBe(true);
    expect(isAutoSettleDays(MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS + 1)).toBe(false);

    const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
    const makeFailoverEntry = (index: number) => ({
      instanceId: ProviderInstanceId.make(`provider_${index}`),
      model: `model-${index}`,
    });
    expect(() =>
      decodeServerSettings({
        quotaFailoverChain: Array.from({ length: MAX_FAILOVER_CHAIN_LAYERS }, (_, index) =>
          makeFailoverEntry(index),
        ),
      }),
    ).not.toThrow();
    expect(() =>
      decodeServerSettings({
        quotaFailoverChain: Array.from({ length: MAX_FAILOVER_CHAIN_LAYERS + 1 }, (_, index) =>
          makeFailoverEntry(index),
        ),
      }),
    ).toThrow();

    const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);
    expect(() =>
      decodeCodexSettings({ maxConcurrentDelegatedSessions: MAX_CONCURRENT_DELEGATED_SESSIONS }),
    ).not.toThrow();
    expect(() =>
      decodeCodexSettings({
        maxConcurrentDelegatedSessions: MAX_CONCURRENT_DELEGATED_SESSIONS + 1,
      }),
    ).toThrow();
  });

  it("matches schema-enforced voice dictionary limits", () => {
    const isVoiceDictionary = Schema.is(VoiceDictionary);
    const maxTerm = "a".repeat(VOICE_DICTIONARY_MAX_TERM_LENGTH);
    const tooLongTerm = "a".repeat(VOICE_DICTIONARY_MAX_TERM_LENGTH + 1);

    expect(
      isVoiceDictionary(
        Array.from({ length: VOICE_DICTIONARY_MAX_ENTRIES }, (_, index) => ({
          term: `word-${index}`,
        })),
      ),
    ).toBe(true);
    expect(
      isVoiceDictionary(
        Array.from({ length: VOICE_DICTIONARY_MAX_ENTRIES + 1 }, (_, index) => ({
          term: `word-${index}`,
        })),
      ),
    ).toBe(false);

    expect(
      isVoiceDictionary([
        {
          term: maxTerm,
          aliases: Array.from({ length: VOICE_DICTIONARY_MAX_ALIASES }, (_, index) => `a${index}`),
        },
      ]),
    ).toBe(true);
    expect(
      isVoiceDictionary([
        {
          term: maxTerm,
          aliases: Array.from(
            { length: VOICE_DICTIONARY_MAX_ALIASES + 1 },
            (_, index) => `a${index}`,
          ),
        },
      ]),
    ).toBe(false);
    expect(isVoiceDictionary([{ term: tooLongTerm }])).toBe(false);
  });
});
