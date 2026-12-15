import { useSyncExternalStore } from "react";
import { resolveStorage } from "../state/localPersistence.ts";

export type Language = "en" | "sr-Cyrl";
type Forms = { readonly one: string; readonly few: string; readonly other: string };
export type Messages = Readonly<Record<string, string | Forms>>;
type Domain = keyof typeof import("./serbian.ts").default;
type Values = Readonly<Record<string, string | number>>;
export type Translator = (source: string, values?: Values) => string;

const LANGUAGE_KEY = "hobotnica.cockpit.v1.language";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
let language: Language = "en";
let revision = 0;
let translations: Readonly<Record<string, Messages>> = {};
const functions = new Map<string, Translator>();
let plurals: Intl.PluralRules | undefined;

export function getLanguage(): Language {
  return language;
}
export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, getLanguage, getLanguage);
}

export function sourceText(template: string, values?: Values) {
  if (!values) return template;
  return template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (token: string, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : token,
  );
}

function lookup(messages: Messages | undefined, source: string) {
  return messages && Object.hasOwn(messages, source) ? messages[source] : undefined;
}

/** Translate interface copy only. User text, model names and ids belong in named substitutions. */
export function getT(domain: Domain): Translator {
  if (language === "en") return sourceText;
  const existing = functions.get(domain);
  if (existing) return existing;
  const table = translations[domain];
  const translate: Translator = (source, values) => {
    const message = lookup(table, source) ?? lookup(translations.common, source) ?? source;
    if (typeof message === "string") return sourceText(message, values);
    plurals ??= new Intl.PluralRules("sr-Cyrl");
    const form = plurals.select(Number(values?.count));
    return sourceText(
      form === "one" ? message.one : form === "few" ? message.few : message.other,
      values,
    );
  };
  functions.set(domain, translate);
  return translate;
}

export function useT(domain: Domain): Translator {
  useLanguage();
  return getT(domain);
}

export async function setLanguage(next: Language) {
  const request = ++revision;
  const catalog = next === "sr-Cyrl" ? (await import("./serbian.ts")).default : {};
  if (revision !== request) return;
  language = next;
  translations = catalog;
  functions.clear();
  if (typeof document !== "undefined") document.documentElement.lang = next;
  try {
    resolveStorage()?.setItem(LANGUAGE_KEY, next);
  } catch {
    // The choice still applies in a private window with disabled local storage.
  }
  for (const listener of listeners) listener();
}

export function resetI18nForTest(): void {
  revision += 1;
  language = "en";
  translations = {};
  functions.clear();
  plurals = undefined;
  listeners.clear();
  if (typeof document !== "undefined") document.documentElement.removeAttribute("lang");
  try {
    resolveStorage()?.removeItem(LANGUAGE_KEY);
  } catch {
    // Storage may be unavailable in private or restricted test contexts.
  }
}

export function restoreLanguage(): Promise<void> | undefined {
  try {
    if (resolveStorage()?.getItem(LANGUAGE_KEY) === "sr-Cyrl") return setLanguage("sr-Cyrl");
  } catch {
    // English stays usable if preferences are inaccessible.
  }
}
