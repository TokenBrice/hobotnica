import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { pushEscapeLayer } from "../state/escapeLayers.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import {
  availableRosterId,
  rosterFromDraft,
  seatsFromAgents,
  slugifyRosterId,
  type RosterDraft,
} from "../state/teamRosters.ts";
import { ModalShell } from "./ModalShell.tsx";
import { RosterEditor, validateRosterEditor } from "./RosterEditor.tsx";
import type { RosterSourceAgent } from "../state/workspaceTypes.ts";

const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];

export function SaveRosterDialog() {
  const target = useCockpitStore((state) => state.saveRosterTarget);
  if (!target) return null;
  const close = () => {
    const store = useCockpitStore.getState();
    if (store.saveRosterTarget === target) store.openSaveRosterDialog(null);
  };
  return (
    <RosterForm
      key={JSON.stringify([target.threadId, target.waveId])}
      agents={target.agents}
      defaultName={target.defaultName}
      onClose={close}
    />
  );
}

function RosterForm({
  agents,
  defaultName,
  onClose,
}: {
  readonly agents: ReadonlyArray<RosterSourceAgent>;
  readonly defaultName: string;
  readonly onClose: () => void;
}) {
  const t = useT("fleet");
  const providers = useCockpitStore((state) => state.providers);
  const rosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const settingsLoaded = useCockpitStore((state) => state.settings !== null);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [draft, setDraft] = useState<RosterDraft>(() => ({
    id: availableRosterId(slugifyRosterId(defaultName).replace(/-$/u, ""), rosters),
    idTouched: false,
    name: defaultName.slice(0, 100),
    keywordsText: "",
    maxParallelText: "",
    seats: seatsFromAgents(agents, providers),
  }));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  useRestoreFocus(true, nameInputRef);

  const dismiss = useEffectEvent(() => {
    if (!saving) onClose();
  });
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- holds the dialog's place in the App Escape layer stack while it is mounted
  useEffect(() => pushEscapeLayer(() => dismiss()), []);

  const validationError = validateRosterEditor(draft, rosters);

  const handleSave = async () => {
    if (validationError !== null || saving || !settingsLoaded) return;
    setSaving(true);
    setSaveError(null);
    try {
      await updateSettings({ patch: { teamRosters: [...rosters, rosterFromDraft(draft)] } });
      onClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  };

  const body = globalThis.document?.body;
  if (!body) return null;
  return createPortal(
    <ModalShell
      label={t("Save as roster")}
      dialogRef={dialogRef}
      onDismiss={() => {
        if (!saving) onClose();
      }}
      onKeyDown={(event) => handleModalFocusTrap(event, dialogRef.current)}
      focusable
      className="flex h-[min(640px,calc(100vh-48px))] w-[780px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-popover)] px-4 py-3">
        <h2 className="truncate text-sm font-semibold text-[var(--ink-primary)]">
          {t("Save as roster")}
        </h2>
      </header>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4">
        <p className="mb-2.5 text-2xs text-[var(--ink-secondary)]">
          {t(
            "Seats come from this wave's models and efforts. Task prompts and roles are left to the orchestrating agent.",
          )}
        </p>
        <RosterEditor
          disabled={saving}
          draft={draft}
          providers={providers}
          error={saveError ?? validationError}
          nameInputRef={nameInputRef}
          onChange={setDraft}
        />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--hairline-subtle)] px-4 py-3">
        <button
          type="button"
          disabled={saving}
          onClick={onClose}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
        >
          {t("Cancel")}
        </button>
        <button
          type="button"
          disabled={saving || validationError !== null || !settingsLoaded}
          onClick={() => void handleSave()}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {saving ? t("Saving...") : t("Save roster")}
        </button>
      </div>
    </ModalShell>,
    body,
  );
}
