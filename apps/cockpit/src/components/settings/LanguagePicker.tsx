import { Languages, Check } from "lucide-react";
import { useState } from "react";
import { setLanguage, useLanguage, useT, type Language } from "../../i18n/index.ts";

export function LanguagePicker() {
  const current = useLanguage();
  const t = useT("shell");
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const change = async (next: Language) => {
    if (loading || next === current) return;
    setFailed(false);
    setLoading(true);
    try {
      await setLanguage(next);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3 text-ui">
      <div className="flex items-center gap-2 font-medium text-[var(--ink-primary)]">
        <Languages className="size-4 text-[var(--syn-cyan)]" aria-hidden="true" />
        {t("Interface language")}
      </div>
      <div
        role="group"
        aria-label={t("Interface language")}
        aria-busy={loading}
        className="flex flex-wrap gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] p-1"
      >
        {(["en", "sr-Cyrl"] as const).map((lang) => (
          <button
            type="button"
            key={lang}
            lang={lang}
            aria-pressed={lang === current}
            aria-disabled={loading}
            onClick={() => void change(lang)}
            className="inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-chip)] border border-transparent px-3 text-ui text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--ring-focus)] aria-pressed:border-[var(--syn-cyan-border)] aria-pressed:bg-[var(--syn-cyan-surface)] aria-pressed:text-[var(--syn-cyan)]"
          >
            <Check
              aria-hidden="true"
              className={lang === current ? "size-3" : "invisible size-3"}
            />
            {lang === "en" ? "English" : "Српски (ћирилица)"}
          </button>
        ))}
      </div>
      {failed ? (
        <p role="alert" className="basis-full text-[var(--status-failed)]">
          {t("Could not load this language. Try again.")}
        </p>
      ) : null}
    </div>
  );
}
