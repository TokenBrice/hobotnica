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

export function buildVoiceSttPrompt(
  entries: ReadonlyArray<VoiceDictionaryEntry>,
  maxChars = 480,
  contextHints: ReadonlyArray<string> = [],
): string | undefined {
  const seen = new Set<string>();
  let prompt = "";
  const append = (raw: string) => {
    const term = normalize(raw);
    const key = term.toLowerCase();
    if (!term || seen.has(key)) return true;
    const next = prompt ? prompt + ", " + term : term;
    if (next.length > maxChars) return false;
    seen.add(key);
    prompt = next;
    return true;
  };
  for (const { term } of entries) {
    if (!append(term)) return prompt || undefined;
  }
  for (const hint of contextHints) {
    if (!append(hint)) break;
  }
  return prompt || undefined;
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
