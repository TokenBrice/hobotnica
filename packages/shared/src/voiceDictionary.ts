import type { WireVoiceDictionaryEntry as VoiceDictionaryEntry } from "@hobotnica/contracts/cockpitWireTypes";
import {
  VOICE_DICTIONARY_MAX_ENTRIES as maxEntries,
  VOICE_DICTIONARY_MAX_ALIASES as maxAliases,
} from "./wireConstants.ts";

const normalize = (word: string) => word.trim().normalize("NFC");
const letter = String.raw`[\p{L}\p{M}\p{N}_]`;
const identifier = String.raw`[\p{L}\p{M}\p{N}_-]`;
// Flags, paths and dotted names match only as a whole, so a phrase can never rewrite part of one.
// A path leaves out the punctuation that ends its clause.
const path = String.raw`(?<!\S)(?=\S*\/)\S*[^\s.,;:!?)\]}"']`;
const flag = String.raw`(?<!${identifier})--?${letter}[^\s,;()\[\]{}]*`;
const dotted = String.raw`(?<!${identifier})${identifier}*(?:\.${identifier}+)+`;
const hyphen = String.raw`(?<=${letter})-(?=${letter})`;
// Speech recognition may add a stray period inside a phrase. Line breaks always end one.
const gap = String.raw`[\t\p{Zs}]+|(?<=[^\s-])\.[\t\p{Zs}]+(?=[^\s-])`;
const tokenPattern = new RegExp(
  String.raw`(${path}|${flag}|${dotted}|${letter}+)|(${hyphen})|(${gap})|.`,
  "gsu",
);

interface Token {
  readonly index: number;
  readonly key: string;
  readonly word: boolean;
  /** Joins two words, as in `claude-code`. */
  readonly hyphen: boolean;
}

function tokenize(text: string): ReadonlyArray<Token> {
  return Array.from(text.matchAll(tokenPattern), (match) => ({
    index: match.index,
    key: match[2] || match[3] ? " " : match[0].toLowerCase().replaceAll("’", "'"),
    word: !!match[1],
    hyphen: !!match[2],
  }));
}

const matchKey = (word: string) =>
  tokenize(normalize(word))
    .map(({ key }) => key)
    .join("");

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
  fallbackHints: ReadonlyArray<string> = [],
): string | undefined {
  const seen = new Set<string>();
  let prompt = "";
  // Project context goes first, then explicit dictionary terms, then low-priority fallback hints.
  for (const raw of [...contextHints, ...entries.map(({ term }) => term), ...fallbackHints]) {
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

interface PhraseNode {
  readonly next: Map<string, PhraseNode>;
  term?: string;
}

export interface CompiledVoiceDictionary {
  readonly phrases: ReadonlyMap<string, PhraseNode>;
}

// A trie shares phrase prefixes and avoids generating a regex too large for the engine
// when all 100 entries have eight long multi-word aliases.
export function compileVoiceDictionary(
  entries: ReadonlyArray<VoiceDictionaryEntry>,
): CompiledVoiceDictionary {
  const phrases = new Map<string, PhraseNode>();
  for (const entry of entries) {
    const term = normalize(entry.term);
    if (entry.promptOnly || !term) continue;
    for (const word of [term, ...(entry.aliases ?? [])]) {
      let next = phrases;
      let node: PhraseNode | undefined;
      for (const token of tokenize(normalize(word))) {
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
  return { phrases };
}

/** Whether the match is only a part of the full term already written there, as `opus` in `Opus 4.5`. */
function isInsideTerm(text: string, start: number, end: number, term: string) {
  if (term.length <= end - start) return false;
  const matched = text.slice(start, end).toLowerCase();
  const full = term.toLowerCase();
  for (let at = full.indexOf(matched); at !== -1; at = full.indexOf(matched, at + 1)) {
    if (at <= start && text.slice(start - at, start - at + term.length).toLowerCase() === full) {
      return true;
    }
  }
  return false;
}

export function applyVoiceDictionary(
  text: string,
  entries: ReadonlyArray<VoiceDictionaryEntry> | CompiledVoiceDictionary,
): string {
  const input = text.normalize("NFC");
  const { phrases } = "phrases" in entries ? entries : compileVoiceDictionary(entries);
  if (!phrases.size) return input;
  const tokens = tokenize(input);
  // A hyphen joins the words of a phrase, but a phrase never matches part of a longer compound.
  const continues = (token: Token | undefined) => !!token && (token.word || token.hyphen);
  let output = "";
  let written = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (continues(tokens[i - 1])) continue;
    let next = phrases;
    let term: string | undefined;
    let last = i;
    for (let j = i; j < tokens.length; j++) {
      const node = next.get(tokens[j]!.key);
      if (!node) break;
      if (node.term && !continues(tokens[j + 1])) {
        term = node.term;
        last = j;
      }
      next = node.next;
    }
    if (!term) continue;
    const start = tokens[i]!.index;
    const end = tokens[last + 1]?.index ?? input.length;
    if (!isInsideTerm(input, start, end, term)) {
      output += input.slice(written, start) + term;
      written = end;
    }
    i = last;
  }
  return output + input.slice(written);
}
