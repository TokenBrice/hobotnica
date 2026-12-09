// Mirrors MAX_DELEGATION_GUIDANCE_LENGTH in @hobotnica/contracts (cockpit imports contracts as types only).
const MAX_DELEGATION_GUIDANCE_LENGTH = 1000;

const SAVE_CLASS =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40";

interface DelegationGuidanceProps {
  readonly value: string;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly settingsLoaded: boolean;
  readonly onChange: (value: string) => void;
  readonly onSave: () => void;
}

export function DelegationGuidance({
  value,
  dirty,
  saving,
  settingsLoaded,
  onChange,
  onSave,
}: DelegationGuidanceProps) {
  return (
    <section className="space-y-1.5">
      <label
        htmlFor="settings-delegation-guidance"
        className="font-medium text-[var(--ink-primary)]"
      >
        Delegation guidance
      </label>
      <p id="settings-delegation-guidance-hint" className="text-2xs text-[var(--ink-muted)]">
        The orchestrating agent reads this as operatorGuidance each time it calls
        orchestrator_capabilities, so an edit reaches a thread on its next call. At most 1,000
        characters. A repository can add its own delegationGuidance in hobotnica.json, returned
        beside it as projectGuidance; this text wins a conflict.
      </p>
      <textarea
        id="settings-delegation-guidance"
        aria-describedby="settings-delegation-guidance-hint"
        rows={6}
        maxLength={MAX_DELEGATION_GUIDANCE_LENGTH}
        className="block w-full min-w-0 resize-none overflow-x-hidden overflow-y-auto break-words rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="tabular-nums text-2xs text-[var(--ink-muted)]">
          {value.length}/{MAX_DELEGATION_GUIDANCE_LENGTH}
        </span>
        <button
          type="button"
          disabled={!settingsLoaded || !dirty || saving}
          onClick={onSave}
          className={SAVE_CLASS}
        >
          Save guidance
        </button>
      </div>
    </section>
  );
}
