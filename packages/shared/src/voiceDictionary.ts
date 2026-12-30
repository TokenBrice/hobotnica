import type { WireVoiceDictionaryEntry as VoiceDictionaryEntry } from "@hobotnica/contracts/cockpitWireTypes";
import {
  VOICE_DICTIONARY_MAX_ENTRIES as maxEntries,
  VOICE_DICTIONARY_MAX_ALIASES as maxAliases,
} from "./wireConstants.ts";

const normalize = (word: string) => word.trim().normalize("NFC");
const separator = /(?<=[^\s-])(?:[\s-]+|\.\s+)(?=[^\s-])/gu;
const identifier = String.raw`[\p{L}\p{M}\p{N}_-]`;
const dotted = String.raw`${identifier}*(?:\.${identifier}+)+`;
const dottedKey = new RegExp(String.raw`^(?!-)${dotted}$`, "u");

function matchKey(word: string) {
  const key = normalize(word).toLowerCase().replaceAll("’", "'");
  return dottedKey.test(key) ? key : key.replace(separator, " ");
}

function entryKeys(entry: VoiceDictionaryEntry) {
  return new Set([entry.term, ...(entry.aliases ?? [])].map(matchKey).filter(Boolean));
}

export function findVoiceDictionaryCollisions(
  entries: ReadonlyArray<VoiceDictionaryEntry>,
  projectEntries: ReadonlyArray<VoiceDictionaryEntry> = [],
): ReadonlyArray<string> {
  const claimed = new Set<string>();
  for (const entry of projectEntries) {
    for (const key of entryKeys(entry)) claimed.add(key);
  }
  const collisions = new Set<string>();
  for (const entry of entries) {
    for (const key of entryKeys(entry)) {
      if (claimed.has(key)) collisions.add(key);
      claimed.add(key);
    }
  }
  return [...collisions];
}

export function mergeVoiceDictionaries(
  personal: ReadonlyArray<VoiceDictionaryEntry>,
  project: ReadonlyArray<VoiceDictionaryEntry> = [],
): ReadonlyArray<VoiceDictionaryEntry> {
  const claimed = new Set<string>();
  const merged: VoiceDictionaryEntry[] = [];
  for (const entries of [project, personal]) {
    for (const entry of entries) {
      const term = normalize(entry.term);
      const key = matchKey(term);
      if (!key || claimed.has(key)) continue;
      claimed.add(key);
      const aliases: string[] = [];
      for (const word of entry.aliases ?? []) {
        const alias = normalize(word);
        const aliasKey = matchKey(alias);
        if (!aliasKey || claimed.has(aliasKey)) continue;
        claimed.add(aliasKey);
        aliases.push(alias);
        if (aliases.length === maxAliases) break;
      }
      merged.push({
        term,
        ...(aliases.length ? { aliases } : {}),
        ...(entry.promptOnly ? { promptOnly: true } : {}),
      });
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

// Protected spans must be split out before matching phrases. A phrase could otherwise
// consume the start of a path, or read the dashes before a flag as a word separator.
const path = String.raw`(?<!\S)(?=\S*\/)\S+`;
const flag = String.raw`--?[\p{L}\p{M}\p{N}_][^\s,;()\[\]{}]*`;
const protectedToken = new RegExp(
  String.raw`${path}|(?<!${identifier})(?:${flag}|${dotted})`,
  "gu",
);

const tokenPattern = new RegExp(String.raw`([\p{L}\p{M}\p{N}_]+)|(${separator.source})|.`, "gsu");

function tokenize(text: string) {
  return Array.from(text.matchAll(tokenPattern), (match) => ({
    index: match.index,
    word: !!match[1],
    key: match[2] ? " " : match[0] === "’" ? "'" : match[0].toLowerCase(),
  }));
}

interface PhraseNode {
  readonly next: Map<string, PhraseNode>;
  term?: string;
}

export interface CompiledVoiceDictionary {
  readonly phrases: ReadonlyMap<string, PhraseNode>;
  readonly identifiers: ReadonlyMap<string, string>;
}

// A trie shares phrase prefixes and avoids generating a regex too large for the engine
// when all 100 entries have eight long multi-word aliases.
export function compileVoiceDictionary(
  entries: ReadonlyArray<VoiceDictionaryEntry>,
): CompiledVoiceDictionary {
  const phrases = new Map<string, PhraseNode>();
  const identifiers = new Map<string, string>();
  for (const entry of entries) {
    const term = normalize(entry.term);
    if (entry.promptOnly || !term) continue;
    for (const key of entryKeys(entry)) {
      if (dottedKey.test(key)) {
        if (!identifiers.has(key)) identifiers.set(key, term);
        continue;
      }
      let next = phrases;
      let node: PhraseNode | undefined;
      for (const token of tokenize(key)) {
        node = next.get(token.key);
        if (!node) {
          node = { next: new Map() };
          next.set(token.key, node);
        }
        next = node.next;
      }
      if (node) node.term ??= term;
    }
  }
  return { phrases, identifiers };
}

function rewriteProse(text: string, phrases: CompiledVoiceDictionary["phrases"]) {
  if (!text || !phrases.size) return text;
  const tokens = tokenize(text);
  let output = "";
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i - 1]?.word) continue;
    let next = phrases;
    let term: string | undefined;
    let last = i;
    for (let j = i; j < tokens.length; j++) {
      const node = next.get(tokens[j]!.key);
      if (!node) break;
      if (node.term && !tokens[j + 1]?.word) {
        term = node.term;
        last = j;
      }
      next = node.next;
    }
    if (term) {
      output += text.slice(start, tokens[i]!.index) + term;
      start = tokens[last + 1]?.index ?? text.length;
      i = last;
    }
  }
  return output + text.slice(start);
}

export function applyVoiceDictionary(
  text: string,
  entries: ReadonlyArray<VoiceDictionaryEntry> | CompiledVoiceDictionary,
): string {
  const input = text.normalize("NFC");
  const { phrases, identifiers } = "phrases" in entries ? entries : compileVoiceDictionary(entries);
  if (!phrases.size && !identifiers.size) return input;
  let output = "";
  let start = 0;
  for (const { 0: token, index } of input.matchAll(protectedToken)) {
    output += rewriteProse(input.slice(start, index), phrases);
    output += identifiers.get(token.toLowerCase()) ?? token;
    start = index + token.length;
  }
  return output + rewriteProse(input.slice(start), phrases);
}
