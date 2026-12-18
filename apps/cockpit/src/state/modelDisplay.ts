import type { Language, Translator } from "../i18n/index.ts";

/**
 * Display-only model naming. Every function here returns new strings for rendering; model slugs,
 * ids, provider names and payloads are never rewritten. Words are spelled out only for built-in
 * catalog vocabulary, so user-custom and unknown names render exactly as the provider sent them.
 */

// Serbian Cyrillic spellings of built-in catalog words. A name with any other word stays verbatim.
const SERBIAN_MODEL_WORDS: Readonly<Record<string, string>> = {
  GPT: "ГПТ",
  Claude: "Клод",
  Opus: "Опус",
  Sonnet: "Сонет",
  Haiku: "Хаику",
  Fable: "Фејбл",
  Gemini: "Џемини",
  Flash: "Флеш",
  Pro: "Про",
  Neon: "Неон",
  Carbon: "Карбон",
  Argon: "Аргон",
  Hydrogen: "Хидроген",
  Helium: "Хелијум",
  Astra: "Астра",
  Sol: "Сол",
  Luna: "Луна",
  Terra: "Тера",
  Mini: "Мини",
  Nano: "Нано",
  Codex: "Кодекс",
  Spark: "Спарк",
  DeepSeek: "ДипСик",
  GLM: "ГЛМ",
  Grok: "Грок",
  Build: "Билд",
  Kimi: "Кими",
  Qwen: "Квен",
  Daybreak: "Дејбрејк",
  Blue: "Блу",
  Red: "Ред",
  Low: "Ниско",
  Medium: "Средње",
  High: "Високо",
};

const NAME_SEPARATOR = /([\s\-()/·,:]+)/u;
const HAS_DIGIT = /\d/u;

/**
 * Serbian Cyrillic spelling of a built-in catalog model name, for example
 * `localizeModelName("Claude Opus 5.5", "sr-Cyrl")` is `"Клод Опус 5.5"`. Version numbers and
 * alphanumeric ids (`6.3`, `V4`, `120B`) keep their Latin form. English, `isCustom` names and names
 * containing any word outside the built-in catalog come back unchanged.
 */
export function localizeModelName(name: string, language: Language, isCustom = false): string {
  if (language !== "sr-Cyrl" || isCustom) return name;
  const parts = name.split(NAME_SEPARATOR);
  let changed = false;
  const localized: string[] = [];
  for (const part of parts) {
    if (part.length === 0 || NAME_SEPARATOR.test(part) || HAS_DIGIT.test(part)) {
      localized.push(part);
      continue;
    }
    const word = Object.hasOwn(SERBIAN_MODEL_WORDS, part) ? SERBIAN_MODEL_WORDS[part] : undefined;
    if (word === undefined) return name;
    changed = true;
    localized.push(word);
  }
  return changed ? localized.join("") : name;
}

export interface ModelDisplaySource {
  readonly name: string;
  readonly slug: string;
  readonly shortName?: string | null | undefined;
  readonly isCustom?: boolean | undefined;
  readonly aliases?: ReadonlyArray<string> | undefined;
}

export interface ModelDisplay {
  /** Name to render; Serbian Cyrillic for built-in catalog names in `sr-Cyrl`. */
  readonly label: string;
  /** Compact name for tight spots (trigger, deck header), localized the same way. */
  readonly shortLabel: string;
  /** Provider-sent name, shown beside `label` whenever the two differ. */
  readonly original: string;
  /** Raw model slug, never localized. */
  readonly slug: string;
  readonly localized: boolean;
  /** Lowercase haystack with the localized and Latin names, short names, slug and aliases. */
  readonly searchText: string;
}

/**
 * Everything a surface needs to show a model in the current language while keeping the original
 * name, slug and Latin search terms: `describeModelDisplay(model, useLanguage())`.
 */
export function describeModelDisplay(model: ModelDisplaySource, language: Language): ModelDisplay {
  const label = localizeModelName(model.name, language, model.isCustom);
  const shortSource = model.shortName?.trim() ? model.shortName.trim() : model.name;
  const shortLabel = localizeModelName(shortSource, language, model.isCustom);
  return {
    label,
    shortLabel,
    original: model.name,
    slug: model.slug,
    localized: label !== model.name,
    searchText: [label, shortLabel, model.name, shortSource, model.slug, ...(model.aliases ?? [])]
      .join(" ")
      .toLowerCase(),
  };
}

// Option labels and their spelling variants, keyed by a case- and separator-free form. Values are
// composer catalog keys; Ultrathink and Ultracode stay verbatim because users type them in prompts.
const OPTION_LABEL_KEYS: Readonly<Record<string, string>> = {
  none: "None (effort)",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  med: "Medium",
  high: "High",
  xhigh: "Extra High",
  extrahigh: "Extra High",
  veryhigh: "Extra High",
  max: "Max",
  maximum: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
  standard: "Standard",
  fast: "Fast",
  flex: "Flex",
  ultrafast: "Ultrafast",
  priority: "Priority",
  default: "Default",
  auto: "Auto",
  off: "Off",
  on: "On",
  plan: "Plan",
  reasoning: "Reasoning",
  reasoningeffort: "Reasoning effort",
  effort: "Effort",
  thinking: "Thinking (option)",
  thinkinglevel: "Thinking level",
  thinkingeffort: "Thinking level",
  servicetier: "Service Tier",
  fastmode: "Fast Mode",
  contextwindow: "Context Window",
  mode: "Mode",
  cyberaccess: "Cyber Access",
  evenfastermoreexpensive: "Even faster, more expensive",
  xhigheffortplusmultiagentworkfloworchestration:
    "xhigh effort plus multi-agent workflow orchestration",
};

function optionLabelKey(label: string): string | null {
  const normalized = label.toLowerCase().replace(/[\s_\-.,]+/gu, "");
  return Object.hasOwn(OPTION_LABEL_KEYS, normalized)
    ? (OPTION_LABEL_KEYS[normalized] ?? null)
    : null;
}

/**
 * Localized option label, effort level, mode label or known description, e.g.
 * `localizeOptionLabel("xhigh", getT("composer"))`. Pass the composer translator: the keys live in
 * that domain. Unknown and provider-custom labels, and every label in English, come back verbatim.
 */
export function localizeOptionLabel(label: string, t: Translator): string {
  const key = optionLabelKey(label);
  if (key === null) return label;
  const translated = t(key);
  return translated === key ? label : translated;
}
