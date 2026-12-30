import type {
  VoiceDictionaryEntry,
  VOICE_DICTIONARY_MAX_ENTRIES,
  VOICE_DICTIONARY_MAX_ALIASES,
} from "@hobotnica/contracts";

// Keep the schema runtime out of shared string operations.
const maxEntries: typeof VOICE_DICTIONARY_MAX_ENTRIES = 100;
const maxAliases: typeof VOICE_DICTIONARY_MAX_ALIASES = 8;
const normalize = (word: string) => word.trim().normalize("NFC");

export function mergeVoiceDictionaries(
  personal: ReadonlyArray<VoiceDictionaryEntry>,
  project: ReadonlyArray<VoiceDictionaryEntry> = [],
): ReadonlyArray<VoiceDictionaryEntry> {
  const claimed = new Set<string>();
  const merged: VoiceDictionaryEntry[] = [];
  for (const entries of [project, personal]) {
    for (const entry of entries) {
      const term = normalize(entry.term);
      const key = term.toLowerCase();
      if (!term || claimed.has(key)) continue;
      claimed.add(key);
      const aliases: string[] = [];
      for (const word of entry.aliases ?? []) {
        const alias = normalize(word);
        const aliasKey = alias.toLowerCase();
        if (!alias || claimed.has(aliasKey)) continue;
        claimed.add(aliasKey);
        aliases.push(alias);
        if (aliases.length === maxAliases) break;
      }
      merged.push(aliases.length ? { term, aliases } : { term });
      if (merged.length === maxEntries) return merged;
    }
  }
  return merged;
}

/** Whisper keeps only the last 224 prompt tokens, so the default stays well below that. */
export function buildVoiceSttPrompt(
  entries: ReadonlyArray<VoiceDictionaryEntry>,
  maxChars = 200,
  contextHints: ReadonlyArray<string> = [],
): string | undefined {
  const seen = new Set<string>();
  let prompt = "";
  // Hints go first so a large dictionary cannot displace the project, repository or branch.
  for (const raw of [...contextHints, ...entries.map(({ term }) => term)]) {
    const term = normalize(raw);
    const key = term.toLowerCase();
    if (!term || seen.has(key)) continue;
    const next = prompt ? prompt + ", " + term : term;
    // One character stays free for the closing period.
    if (next.length >= maxChars) continue;
    seen.add(key);
    prompt = next;
  }
  if (!prompt) return undefined;
  return /[.!?…]$/u.test(prompt) ? prompt : prompt + ".";
}

export function applyVoiceDictionary(
  text: string,
  entries: ReadonlyArray<VoiceDictionaryEntry>,
): string {
  const input = text.normalize("NFC");
  const replacements = new Map<string, string>();
  for (const { term, aliases } of entries) {
    for (const word of [term, ...(aliases ?? [])]) {
      const key = normalize(word).toLowerCase();
      if (key && !replacements.has(key)) replacements.set(key, normalize(term));
    }
  }
  if (!replacements.size) return input;
  const alternatives = [...replacements.keys()]
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const pattern = new RegExp(
    String.raw`(?<![\p{L}\p{M}\p{N}_])(?:${alternatives})(?![\p{L}\p{M}\p{N}_])`,
    "giu",
  );
  return input.replace(pattern, (word) => replacements.get(word.toLowerCase()) ?? word);
}
