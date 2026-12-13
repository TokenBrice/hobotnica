import { ScrollText } from "lucide-react";
import type { CSSProperties } from "react";
import { useT } from "../../i18n/index.ts";
import { SettingsGroup, settingsGroupTitleId } from "./shared.tsx";

// Mirrors MAX_DELEGATION_GUIDANCE_LENGTH in @hobotnica/contracts (cockpit imports contracts as types only).
const MAX_DELEGATION_GUIDANCE_LENGTH = 1000;
const GROUP_ID = "settings-group-delegation-guidance";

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
  const t = useT("preferences");
  const usage = value.length / MAX_DELEGATION_GUIDANCE_LENGTH;
  return (
    <SettingsGroup
      id={GROUP_ID}
      icon={<ScrollText className="h-4 w-4" />}
      title={t("Delegation guidance")}
      description={t("Operator rules the orchestrating agent reads before it delegates.")}
      meta={
        dirty ? (
          <span className="stg-stamp" data-tone="warn">
            {t("Unsaved")}
          </span>
        ) : null
      }
      padded
    >
      <div className="flex flex-col gap-2">
        <p id="settings-delegation-guidance-hint" className="stg-row-desc">
          {t(
            "The orchestrating agent reads this as operatorGuidance each time it calls orchestrator_capabilities, so an edit reaches a thread on its next call. At most 1,000 characters. A repository can add its own delegationGuidance in hobotnica.json, returned beside it as projectGuidance; this text wins a conflict.",
          )}
        </p>
        <textarea
          id="settings-delegation-guidance"
          aria-labelledby={settingsGroupTitleId(GROUP_ID)}
          aria-describedby="settings-delegation-guidance-hint"
          rows={6}
          maxLength={MAX_DELEGATION_GUIDANCE_LENGTH}
          className="stg-input block w-full resize-none overflow-x-hidden overflow-y-auto break-words"
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        <div
          className="stg-count-meter"
          data-tone={usage > 0.9 ? "warn" : undefined}
          aria-hidden="true"
        >
          <span style={{ width: `${Math.min(usage, 1) * 100}%` } as CSSProperties} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="stg-mono text-[var(--ink-muted)]">
            {value.length}/{MAX_DELEGATION_GUIDANCE_LENGTH}
          </span>
          <button
            type="button"
            disabled={!settingsLoaded || !dirty || saving}
            onClick={onSave}
            className="stg-btn"
            data-variant={dirty ? "primary" : undefined}
          >
            {t("Save guidance")}
          </button>
        </div>
      </div>
    </SettingsGroup>
  );
}
