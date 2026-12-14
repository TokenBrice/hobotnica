import { requestGridSettings } from "../providerSettingsTarget.ts";
import { hudSelectOwnsEscape } from "../hudSelectModel.ts";
import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import { matchRosters } from "@hobotnica/shared/rosterMatch";
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronUp,
  Copy,
  FileCode2,
  Pencil,
  Plus,
  Rocket,
  Users,
} from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { getT, useT } from "../../i18n/index.ts";
import { hasBlockingModal, isImeKeyEvent } from "../../state/cockpitHelpers.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { openMissionDraft } from "../../state/constellationSelectors.ts";
import { formatDashboardMoney } from "../../state/quotaDisplay.ts";
import {
  draftFromRoster,
  rosterFromDraft,
  rosterSeatCount,
  validateRosterDraft,
  type RosterDraft,
} from "../../state/teamRosters.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { RosterEditor } from "../RosterEditor.tsx";
import { Pill } from "./NeuralGridParts.tsx";
import { RosterAlternatives } from "./RosterAlternatives.tsx";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";
import { classifyRosterFit } from "./gridLayout.ts";
import { planRoster, readQuota, type RosterPlan, sourceFromKey } from "./gridWorkload.ts";
import { useQuotaClock, useQuotaProviders } from "./useQuotaProviders.ts";

type OpenSettingsTab = (tab: SettingsModalTab) => void;
export type StartDraft = (projectId?: string) => void;

const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
const MAX_ROSTER_PIPS = 12;
const NEW_ROSTER_DRAFT: RosterDraft = {
  id: "",
  idTouched: false,
  name: "",
  keywordsText: "",
  maxParallelText: "",
  seats: [{ id: "seat-1", count: 1 }],
};

const WAKE_POLICY_LABEL: Readonly<Record<NonNullable<WireTeamRoster["wakePolicy"]>, string>> = {
  all_settled: "Wake when all settle",
  each: "Wake after each seat",
  first_failure_or_all: "Wake on first failure",
};

export type RosterSource =
  | { readonly kind: "local" }
  | { readonly kind: "repo"; readonly projectId: string; readonly projectTitle: string };

export interface RosterEntry {
  readonly key: string;
  readonly roster: WireTeamRoster;
  readonly source: RosterSource;
  /** A local roster with the same id replaces this repository definition. */
  readonly shadowed: boolean;
}

const LOCAL_SOURCE: RosterSource = { kind: "local" };

interface EditingState {
  readonly originalId: string | null;
  readonly sourceKey: string | null;
  readonly initialDraft: RosterDraft;
  readonly draft: RosterDraft;
}

interface ComparingState {
  readonly slotId: string;
  readonly rosterKey: string | null;
}

// Saves against the latest rosters: an edit whose original was deleted meanwhile is re-added.
function upsertRoster(
  current: ReadonlyArray<WireTeamRoster>,
  originalId: string | null,
  roster: WireTeamRoster,
): ReadonlyArray<WireTeamRoster> {
  const matchId =
    originalId !== null && current.some((entry) => entry.id === originalId)
      ? originalId
      : roster.id;
  return current.some((entry) => entry.id === matchId)
    ? current.map((entry) => (entry.id === matchId ? roster : entry))
    : [...current, roster];
}

/**
 * Roster selection and the inline edit session. Unsaved edits stay local to the workbench;
 * nothing writes settings before an explicit Save and nothing reserves provider capacity.
 */
export function useRosterWorkbench(scopeProjectId: string | null) {
  const rosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const settingsLoaded = useCockpitStore((state) => state.settings !== null);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const projectFilterId = useCockpitStore((state) => state.selectedProjectFilterId);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [editorOpen, setEditorOpen] = useState(true);
  const [discardPromptOpen, setDiscardPromptOpen] = useState(false);
  const [pendingEditTarget, setPendingEditTarget] = useState<{
    readonly originalId: string | null;
    readonly sourceKey: string | null;
    readonly draft: RosterDraft;
  } | null>(null);
  const [comparing, setComparing] = useState<ComparingState | null>(null);
  const [pendingCompare, setPendingCompare] = useState<ComparingState | null>(null);
  const compareReturnFocusRef = useRef<HTMLElement | null>(null);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const entries = useMemo<ReadonlyArray<RosterEntry>>(() => {
    const localIds = new Set(rosters.map((roster) => roster.id));
    return [
      ...rosters.map((roster) => ({
        key: `local:${roster.id}`,
        roster,
        source: LOCAL_SOURCE,
        shadowed: false,
      })),
      ...Object.values(projectsById)
        .filter(
          (project) =>
            project.archivedAt == null &&
            (scopeProjectId === null || project.id === scopeProjectId),
        )
        .flatMap((project) =>
          (project.repoTeamRosters ?? EMPTY_ROSTERS).map((roster) => ({
            key: `repo:${project.id}:${roster.id}`,
            roster,
            source: { kind: "repo", projectId: project.id, projectTitle: project.title } as const,
            shadowed: localIds.has(roster.id),
          })),
        ),
    ];
  }, [rosters, projectsById, scopeProjectId]);
  const repoRosterCount = entries.length - rosters.length;
  const selectedIndex = Math.max(
    0,
    entries.findIndex((entry) => entry.key === selectedKey),
  );
  const selected = entries[selectedIndex] ?? null;
  const otherRosters =
    editing === null ? rosters : rosters.filter((roster) => roster.id !== editing.originalId);
  const validationError =
    editing === null ? null : validateRosterDraft(editing.draft, otherRosters);
  const dirty =
    editing !== null && JSON.stringify(editing.draft) !== JSON.stringify(editing.initialDraft);
  const editsSelected =
    editing !== null &&
    selected !== null &&
    editing.sourceKey !== null &&
    editing.sourceKey === selected.key;
  const editingNewRoster = editing !== null && editing.sourceKey === null;
  const activeCompareKey = editingNewRoster ? null : (selected?.key ?? null);
  const compareVisible =
    comparing !== null &&
    (comparing.rosterKey === null ? editingNewRoster : activeCompareKey === comparing.rosterKey);
  if (comparing !== null && !compareVisible) {
    setComparing(null);
    setPendingCompare(null);
  }
  const comparingSlotId = compareVisible ? comparing.slotId : null;

  const clearCompareFocus = () => {
    compareReturnFocusRef.current = null;
  };

  const restoreCompareFocus = () => {
    const previous = compareReturnFocusRef.current;
    compareReturnFocusRef.current = null;
    if (previous !== null && previous.isConnected) {
      previous.focus();
    }
  };

  const resetEditorState = () => {
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompare(null);
    setComparing(null);
    compareReturnFocusRef.current = null;
    setSaveError(null);
    setEditing(null);
  };

  const selectKey = (key: string | null) => {
    if (savingRef.current) return;
    setComparing(null);
    setPendingCompare(null);
    compareReturnFocusRef.current = null;
    setSelectedKey(key);
  };

  const startEditing = (
    originalId: string | null,
    draft: RosterDraft,
    sourceKey: string | null = originalId === null ? null : `local:${originalId}`,
  ) => {
    if (savingRef.current) return;
    if (dirty) {
      setPendingCompare(null);
      setPendingEditTarget({ originalId, sourceKey, draft });
      setDiscardPromptOpen(true);
      return;
    }
    setSaveError(null);
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompare(null);
    setComparing(null);
    compareReturnFocusRef.current = null;
    setEditorOpen(true);
    setEditing({ originalId, sourceKey, initialDraft: draft, draft });
  };

  const closeEditor = () => {
    if (savingRef.current) return;
    resetEditorState();
  };

  const discardEdits = () => {
    if (savingRef.current) return;
    const queued = pendingEditTarget;
    const queuedCompare = pendingCompare;
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompare(null);
    setComparing(null);
    setSaveError(null);
    if (queued !== null) {
      compareReturnFocusRef.current = null;
      setEditorOpen(true);
      setEditing({
        originalId: queued.originalId,
        sourceKey: queued.sourceKey,
        initialDraft: queued.draft,
        draft: queued.draft,
      });
    } else {
      setEditing(null);
      if (
        queuedCompare !== null &&
        selected !== null &&
        selected.key === queuedCompare.rosterKey &&
        selected.roster.seats.some((seat) => seat.id === queuedCompare.slotId)
      ) {
        setComparing(queuedCompare);
      } else {
        compareReturnFocusRef.current = null;
      }
    }
  };

  const keepEditing = () => {
    if (savingRef.current) return;
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompare(null);
  };

  const requestCancel = () => {
    if (savingRef.current) return;
    setPendingEditTarget(null);
    setPendingCompare(null);
    if (dirty) {
      setDiscardPromptOpen(true);
      return;
    }
    resetEditorState();
  };

  const compareSeat = (slotId: string) => {
    if (savingRef.current) return;
    const active = globalThis.document?.activeElement;
    if (comparingSlotId === null && active instanceof HTMLElement) {
      compareReturnFocusRef.current = active;
    }
    if (editing !== null && (editsSelected || editingNewRoster)) {
      if (!editing.draft.seats.some((seat) => seat.id === slotId)) return;
      setComparing({ slotId, rosterKey: editing.sourceKey });
      return;
    }
    if (selected === null || !selected.roster.seats.some((seat) => seat.id === slotId)) return;
    if (dirty) {
      setPendingEditTarget(null);
      setPendingCompare({ slotId, rosterKey: selected.key });
      setDiscardPromptOpen(true);
      return;
    }
    if (editing !== null) {
      setEditing(null);
    }
    setComparing({ slotId, rosterKey: selected.key });
  };

  const closeCompare = () => {
    if (savingRef.current) return;
    setComparing(null);
  };

  const applyAlternativeDraft = (nextDraft: RosterDraft) => {
    if (savingRef.current) return;
    if (editing !== null && (editsSelected || editingNewRoster)) {
      setEditing((current) => (current === null ? current : { ...current, draft: nextDraft }));
      setEditorOpen(true);
      setComparing(null);
      return;
    }
    if (selected === null) return;
    if (selected.source.kind === "repo" && selected.shadowed) return;
    const initialDraft = draftFromRoster(selected.roster);
    const originalId = selected.source.kind === "local" ? selected.roster.id : null;
    setSaveError(null);
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompare(null);
    setEditorOpen(true);
    setEditing({ originalId, sourceKey: selected.key, initialDraft, draft: nextDraft });
    setComparing(null);
  };

  const save = async () => {
    if (editing === null || validationError !== null || !settingsLoaded || savingRef.current) {
      return;
    }
    const roster = rosterFromDraft(editing.draft);
    const latest = useCockpitStore.getState().settings?.teamRosters ?? EMPTY_ROSTERS;
    const next = upsertRoster(latest, editing.originalId, roster);
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await updateSettings({ patch: { teamRosters: next } });
      resetEditorState();
      setSelectedKey(`local:${roster.id}`);
    } catch (error) {
      setSaveError(errorMessageOf(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return {
    rosters,
    projectsById,
    settingsLoaded,
    entries,
    repoRosterCount,
    selected,
    selectedIndex,
    selectKey,
    editing,
    editsSelected,
    dirty,
    validationError,
    editorOpen,
    toggleEditor: () => setEditorOpen((open) => !open),
    discardPromptOpen,
    saving,
    saveError,
    startEditing,
    discardEdits,
    keepEditing,
    requestCancel,
    closeEditor,
    promptDiscard: () => {
      if (savingRef.current) return;
      setPendingEditTarget(null);
      setPendingCompare(null);
      setDiscardPromptOpen(true);
    },
    updateDraft: (draft: RosterDraft) => {
      if (savingRef.current) return;
      setEditing((current) => (current === null ? current : { ...current, draft }));
    },
    comparingSlotId,
    compareSeat,
    closeCompare,
    clearCompareFocus,
    restoreCompareFocus,
    applyAlternativeDraft,
    save,
    scopeProjectId,
    // An unscoped Grid still drafts into the composer's current project, so match rosters there.
    draftProjectId: scopeProjectId ?? projectFilterId,
  };
}

export type RosterWorkbench = ReturnType<typeof useRosterWorkbench>;

/** The roster the preview shows: the local draft while it edits the selected roster. */
export function previewRosters(workbench: RosterWorkbench): {
  readonly saved: WireTeamRoster | null;
  readonly draft: WireTeamRoster | null;
} {
  const saved = workbench.selected?.roster ?? null;
  if (workbench.editing === null) return { saved, draft: null };
  const isNewRoster = workbench.editing.sourceKey === null;
  if (workbench.editsSelected || isNewRoster) {
    return {
      saved: isNewRoster ? null : saved,
      draft: workbench.dirty || isNewRoster ? rosterFromDraft(workbench.editing.draft) : null,
    };
  }
  return { saved, draft: null };
}

/**
 * "Use in draft" may only send a keyword that resolves to exactly the selected roster in the
 * target project, so a shadowed or out-keyworded roster is never silently swapped in.
 */
export function draftReadiness(
  workbench: RosterWorkbench,
  entry: RosterEntry,
): {
  readonly projectId: string | null;
  readonly keyword: string | null;
  readonly blocked: string | null;
} {
  const t = getT("grid");
  const keyword = entry.roster.keywords[0] ?? null;
  const projectId =
    entry.source.kind === "repo" ? entry.source.projectId : workbench.draftProjectId;
  if (keyword === null) {
    return {
      projectId,
      keyword,
      blocked: t("Add a keyword so the composer can match this roster"),
    };
  }
  if (entry.shadowed) {
    return {
      projectId,
      keyword,
      blocked: t("A local roster with this ID overrides this definition"),
    };
  }
  if (workbench.editing !== null && workbench.editing.sourceKey === entry.key && workbench.dirty) {
    return { projectId, keyword, blocked: t("Save or discard the roster edits first") };
  }
  const repo =
    projectId === null
      ? EMPTY_ROSTERS
      : (workbench.projectsById[projectId]?.repoTeamRosters ?? EMPTY_ROSTERS);
  const matched = matchRosters(keyword, workbench.rosters, repo);
  if (matched.length !== 1 || matched[0] !== entry.roster) {
    const other = matched.find((roster) => roster !== entry.roster);
    return {
      projectId,
      keyword,
      blocked:
        other !== undefined
          ? t('"{keyword}" resolves to {roster} in this project', {
              keyword,
              roster: other.name,
            })
          : t('"{keyword}" resolves to another roster in this project', { keyword }),
    };
  }
  return { projectId, keyword, blocked: null };
}

/**
 * Folds the roster tag into the new-thread draft, keeping any unsent text. With `onStartDraft`
 * the parent owns the project filter and navigation, so only the draft text is touched here.
 */
function startRosterDraft(
  readiness: ReturnType<typeof draftReadiness>,
  onStartDraft: StartDraft | undefined,
): void {
  if (readiness.blocked !== null || readiness.keyword === null) return;
  const store = useCockpitStore.getState();
  if (onStartDraft === undefined) {
    openMissionDraft(store, { projectId: readiness.projectId, rosterKeyword: readiness.keyword });
    return;
  }
  openMissionDraft(
    {
      updateThreadDraft: store.updateThreadDraft,
      setSelectedProjectFilterId: () => undefined,
      selectThread: () => undefined,
    },
    { rosterKeyword: readiness.keyword },
  );
  onStartDraft(readiness.projectId ?? undefined);
}

function WaveSpecHub({
  workbench,
  entry,
  onStartDraft,
  onCompareSlot,
  defaultCompareSlotId,
}: {
  readonly workbench: RosterWorkbench;
  readonly entry: RosterEntry;
  readonly onStartDraft: StartDraft | undefined;
  readonly onCompareSlot: (slotId: string) => void;
  readonly defaultCompareSlotId: string | null;
}) {
  const t = useT("grid");
  const { roster, source } = entry;
  const readiness = draftReadiness(workbench, entry);
  const useInDraft = () => startRosterDraft(readiness, onStartDraft);
  const shownKeywords = roster.keywords.slice(0, 3);
  const hiddenKeywords = roster.keywords.length - shownKeywords.length;
  const seatCount = rosterSeatCount(roster);
  return (
    <div className="syn-grid-hub" data-wave-spec-hub={roster.id}>
      <div className="syn-grid-hub-head">
        <div className="min-w-0">
          <div className="syn-grid-eyebrow">{t("Wave spec")}</div>
          <div className="syn-grid-hub-name">{roster.name}</div>
        </div>
        <span className="syn-grid-hub-count tabular-nums">
          {t("{seats} · {slots}", {
            seats: t(seatCount === 1 ? "{count} seat" : "{count} seats", { count: seatCount }),
            slots: t(roster.seats.length === 1 ? "{count} slot" : "{count} slots", {
              count: roster.seats.length,
            }),
          })}
        </span>
      </div>
      <div className="syn-grid-fine">
        {t("Parallel · {parallel} · {wakePolicy}", {
          parallel: roster.maxParallel ?? t("all"),
          wakePolicy: t(WAKE_POLICY_LABEL[roster.wakePolicy ?? "all_settled"]),
        })}
      </div>
      {shownKeywords.length > 0 || source.kind === "repo" ? (
        <div className="flex flex-wrap gap-1">
          {shownKeywords.map((keyword) => (
            <Pill key={keyword} tone="cyan">
              {keyword}
            </Pill>
          ))}
          {hiddenKeywords > 0 ? <Pill>+{hiddenKeywords}</Pill> : null}
          {source.kind === "repo" ? (
            <span data-roster-read-only="">
              <Pill
                tone="cyan"
                title={t("Defined in {project} hobotnica.json (read-only)", {
                  project: source.projectTitle,
                })}
              >
                <FileCode2 className="h-2.5 w-2.5" aria-hidden="true" />
                {t("hobotnica.json · read-only")}
              </Pill>
            </span>
          ) : null}
          {source.kind === "repo" && entry.shadowed ? (
            <span data-roster-shadowed="">
              <Pill tone="warn">{t("Shadowed by local roster")}</Pill>
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="syn-grid-hub-actions">
        <button
          type="button"
          className="syn-grid-btn"
          data-tone="cyan"
          data-roster-use-in-draft={roster.id}
          disabled={workbench.saving || readiness.blocked !== null}
          title={
            readiness.blocked ??
            t('Start a mission draft tagged "{keyword}"', { keyword: readiness.keyword ?? "" })
          }
          onClick={useInDraft}
        >
          <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
          {t("Use in draft")}
        </button>
        {defaultCompareSlotId !== null ? (
          <button
            type="button"
            className="syn-grid-btn"
            data-roster-compare={defaultCompareSlotId}
            disabled={workbench.saving}
            aria-expanded={workbench.comparingSlotId !== null}
            onClick={() => onCompareSlot(defaultCompareSlotId)}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Compare alternatives")}
          </button>
        ) : null}
        {source.kind === "local" ? (
          <button
            type="button"
            className="syn-grid-btn"
            disabled={workbench.saving}
            onClick={() => workbench.startEditing(roster.id, draftFromRoster(roster), entry.key)}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Edit Roster")}
          </button>
        ) : entry.shadowed ? null : (
          <button
            type="button"
            className="syn-grid-btn"
            data-roster-override={roster.id}
            disabled={workbench.saving}
            title={t("Copy into a local roster with the same ID, which then overrides this one")}
            onClick={() => workbench.startEditing(null, draftFromRoster(roster), entry.key)}
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Override locally")}
          </button>
        )}
      </div>
      {readiness.blocked !== null && readiness.keyword !== null ? (
        <p className="syn-grid-hub-blocked" data-draft-blocked="">
          {readiness.blocked}
        </p>
      ) : null}
    </div>
  );
}

const TAB_NEXT = new Set(["ArrowDown", "ArrowRight"]);
const TAB_PREVIOUS = new Set(["ArrowUp", "ArrowLeft"]);

/**
 * Always-live Roster Workbench: pick a roster, inspect its per-seat provider fit and colored pips
 * in real time, compare alternatives on any slot, edit inline, or launch directly into a draft.
 */
export function RosterArchitectPanel({
  workbench,
  onOpenTab,
  onStartDraft,
  onCompareSlot,
  plan: providedPlan,
  selectedSlotId = null,
  onSelectSlot,
  now: providedNow,
  readiness,
}: {
  readonly workbench: RosterWorkbench;
  readonly onOpenTab: OpenSettingsTab;
  readonly onStartDraft?: StartDraft | undefined;
  readonly onCompareSlot?: ((slotId: string) => void) | undefined;
  readonly plan?: RosterPlan | null | undefined;
  readonly selectedSlotId?: string | null | undefined;
  readonly onSelectSlot?: ((slotId: string) => void) | undefined;
  readonly now?: number | undefined;
  /** Plan readiness for the shown roster, placed under the actions it gates. */
  readonly readiness?: ReactNode;
}) {
  const t = useT("grid");
  const {
    entries,
    rosters,
    repoRosterCount,
    selected,
    selectedIndex,
    editing,
    editsSelected,
    dirty,
    discardPromptOpen,
    validationError,
    settingsLoaded,
    saving,
    saveError,
    editorOpen,
    comparingSlotId,
    compareSeat,
    closeCompare,
    applyAlternativeDraft,
  } = workbench;
  const reportedProviders = useCockpitStore((state) => state.providers);
  const modelRefreshErrors = useCockpitStore((state) => state.modelRefreshErrors);
  const connectionState = useCockpitStore((state) => state.connectionState);
  const providers = useQuotaProviders(reportedProviders);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const prevCompareOpenRef = useRef(false);
  const idBase = useId();
  const tabId = (index: number) => `${idBase}-tab-${index}`;
  const fallbackNow = useQuotaClock(null, false);
  const now = providedNow ?? fallbackNow;

  const handleCompareSlot = onCompareSlot ?? compareSeat;
  const editingPreview = editing !== null && (editsSelected || editing.sourceKey === null);
  const compareDraft = editingPreview
    ? editing.draft
    : selected !== null
      ? draftFromRoster(selected.roster)
      : null;
  const compareRepoReadOnly =
    !editingPreview && selected !== null && selected.source.kind === "repo";
  const compareRepoShadowed = compareRepoReadOnly && selected.shadowed;
  const compareOpen = comparingSlotId !== null && compareDraft !== null;

  const { saved: savedRoster, draft: draftRoster } = previewRosters(workbench);
  const shownRoster = draftRoster ?? savedRoster;
  const activePlan = useMemo(
    () =>
      providedPlan !== undefined
        ? providedPlan
        : shownRoster === null
          ? null
          : planRoster(shownRoster, providers, t, modelRefreshErrors),
    [providedPlan, shownRoster, providers, t, modelRefreshErrors],
  );

  const defaultCompareSlotId = useMemo(() => {
    if (compareDraft === null || compareDraft.seats.length === 0) return null;
    const plan = planRoster(rosterFromDraft(compareDraft), providers, t, modelRefreshErrors);
    const warned = plan.warnings.find((warning) => warning.level === "check");
    return warned?.slotId ?? compareDraft.seats[0]?.id ?? null;
  }, [compareDraft, providers, t, modelRefreshErrors]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prevents focus falling to body when the trigger that opened Compare unmounted
  useEffect(() => {
    if (prevCompareOpenRef.current && !compareOpen) {
      const doc = globalThis.document;
      const active = doc?.activeElement ?? null;
      if (active === null || active === doc?.body) {
        workbench.restoreCompareFocus();
        const nextActive = doc?.activeElement ?? null;
        if (nextActive === null || nextActive === doc?.body) {
          saveButtonRef.current?.focus();
        }
      } else {
        workbench.clearCompareFocus();
      }
    }
    prevCompareOpenRef.current = compareOpen;
  }, [compareOpen, workbench]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (saving) return;
    const last = entries.length - 1;
    const target =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? last
          : TAB_NEXT.has(event.key)
            ? Math.min(last, selectedIndex + 1)
            : TAB_PREVIOUS.has(event.key)
              ? Math.max(0, selectedIndex - 1)
              : null;
    if (target === null) return;
    event.preventDefault();
    const entry = entries[target];
    if (entry === undefined) return;
    workbench.selectKey(entry.key);
    globalThis.document?.getElementById(tabId(target))?.focus();
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves DOM focus to the safe choice when the discard prompt appears
  useEffect(() => {
    if (discardPromptOpen) keepEditingRef.current?.focus();
  }, [discardPromptOpen]);

  const editingOpen = editing !== null;
  const { keepEditing, promptDiscard, closeEditor } = workbench;
  // Capture Escape anywhere in Grid while Compare Alternatives or the inline roster editor is open (unless a top-level modal owns Escape).
  useEffect(() => {
    if (!editingOpen && !compareOpen) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        hudSelectOwnsEscape(event.target) ||
        event.defaultPrevented ||
        isImeKeyEvent(event) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const state = useCockpitStore.getState();
      if (hasBlockingModal(state) || state.navOverlayOpen) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (saving) return;
      if (compareOpen) closeCompare();
      else if (discardPromptOpen) keepEditing();
      else if (dirty) promptDiscard();
      else closeEditor();
    };
    globalThis.window?.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [
    closeCompare,
    closeEditor,
    compareOpen,
    discardPromptOpen,
    dirty,
    editingOpen,
    keepEditing,
    promptDiscard,
    saving,
  ]);

  // Layer-local Escape: consumed here so the App arbiter does not also leave the Grid lens.
  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "Escape" ||
      hudSelectOwnsEscape(event.target) ||
      event.defaultPrevented ||
      isImeKeyEvent(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (saving) return;
    if (compareOpen) closeCompare();
    else if (discardPromptOpen) keepEditing();
    else workbench.requestCancel();
  };

  const editorTitle =
    editing === null
      ? ""
      : editing.originalId === null
        ? editing.draft.name.trim()
          ? t("New roster · {name}", { name: editing.draft.name.trim() })
          : t("New roster")
        : t("Editing {name}", {
            name:
              rosters.find((roster) => roster.id === editing.originalId)?.name ??
              editing.originalId,
          });

  const panel = (
    <section
      className="syn-grid-deck-card syn-grid-workbench"
      aria-label={t("Roster workbench")}
      data-roster-architect=""
    >
      <header className="syn-grid-panel-head">
        <div className="min-w-0">
          <h2 className="syn-grid-eyebrow">
            {t("Roster workbench")}
            {draftRoster !== null ? (
              <span className="syn-grid-flag" data-tone="brand">
                {t("draft")}
              </span>
            ) : null}
          </h2>
          <div className="syn-grid-fine tabular-nums">
            {t(rosters.length === 1 ? "{count} saved roster" : "{count} saved rosters", {
              count: rosters.length,
            })}
            {repoRosterCount > 0
              ? ` · ${t("{count} from hobotnica.json", { count: repoRosterCount })}`
              : ""}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="syn-grid-btn"
            data-tone="brand"
            disabled={saving}
            onClick={() => workbench.startEditing(null, NEW_ROSTER_DRAFT, null)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("New Roster")}
          </button>
          <button
            type="button"
            className="syn-grid-btn"
            onClick={(event) => requestGridSettings("teams", event.currentTarget, onOpenTab)}
          >
            <Users className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Manage in Settings")}
          </button>
        </div>
      </header>

      {entries.length > 0 ? (
        <div
          role="tablist"
          aria-label={t("Saved rosters")}
          aria-orientation="vertical"
          className="syn-roster-tabs"
        >
          {entries.map((entry, index) => {
            const isSelected = index === selectedIndex;
            const edited = dirty && editing?.sourceKey === entry.key;
            const entryRoster =
              edited && editing !== null ? rosterFromDraft(editing.draft) : entry.roster;
            const entryPlan = planRoster(entryRoster, providers, t, modelRefreshErrors);
            const fit = classifyRosterFit(entryPlan, providers, now, connectionState);
            const seatTotal = rosterSeatCount(entryRoster);
            const pips: Array<{ readonly key: string; readonly color: string }> = [];
            for (const slot of entryPlan.slots) {
              const slotColor = sourceFromKey(slot.source.key, providers).colorVar;
              for (let c = 0; c < slot.count && pips.length < MAX_ROSTER_PIPS; c += 1) {
                pips.push({ key: `${slot.slotId}:${c}`, color: slotColor });
              }
            }
            const hiddenPips = Math.max(0, seatTotal - pips.length);
            const primaryKeyword = entryRoster.keywords[0] ?? null;
            return (
              <button
                key={entry.key}
                id={tabId(index)}
                type="button"
                role="tab"
                disabled={saving}
                aria-selected={isSelected}
                aria-controls={`${idBase}-panel`}
                tabIndex={isSelected ? 0 : -1}
                data-roster-tab={entry.roster.id}
                data-roster-source={entry.source.kind}
                data-roster-edited={edited ? "" : undefined}
                data-roster-fit={fit.state}
                className="syn-roster-tab"
                title={
                  entry.source.kind === "repo"
                    ? t("{project} · hobotnica.json (read-only)", {
                        project: entry.source.projectTitle,
                      })
                    : undefined
                }
                onClick={() => workbench.selectKey(entry.key)}
                onKeyDown={handleTabKeyDown}
              >
                <span className="syn-roster-tab-main">
                  <span className="syn-roster-tab-head">
                    <span className="syn-roster-tab-name">{entry.roster.name}</span>
                    {edited ? <span className="syn-roster-source-badge">{t("edited")}</span> : null}
                    {entry.source.kind === "repo" ? (
                      <span className="syn-roster-source-badge">
                        {entry.shadowed ? t("shadowed") : "hobotnica.json"}
                      </span>
                    ) : null}
                  </span>
                  <span className="syn-roster-tab-meta tabular-nums">
                    {t(seatTotal === 1 ? "{count} seat" : "{count} seats", { count: seatTotal })}
                    {primaryKeyword !== null ? ` · ${primaryKeyword}` : ""}
                  </span>
                </span>
                <span className="syn-roster-tab-end">
                  <span className="syn-roster-pips" aria-hidden="true">
                    {pips.map((pip) => (
                      <span
                        key={pip.key}
                        className="syn-roster-pip"
                        style={{ "--grid-port-color": pip.color } as CSSProperties}
                      />
                    ))}
                    {hiddenPips > 0 ? (
                      <span className="syn-roster-pip-more">+{hiddenPips}</span>
                    ) : null}
                  </span>
                  <span
                    className="syn-roster-fit-badge"
                    data-tone={
                      fit.state === "blocked" ? "fail" : fit.state === "tight" ? "warn" : "ok"
                    }
                  >
                    {fit.state === "blocked"
                      ? t(
                          fit.blockedCount === 1 ? "{count} slot blocked" : "{count} slots blocked",
                          {
                            count: fit.blockedCount,
                          },
                        )
                      : fit.state === "tight"
                        ? t("Tight")
                        : t("Ready")}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {shownRoster !== null && activePlan !== null ? (
        <div
          className="syn-roster-slots"
          data-roster-blueprint={shownRoster.id}
          aria-label={t("Planned roster distribution")}
        >
          {activePlan.slots.length === 0 ? (
            <p className="syn-grid-fine">{t("Add a seat to route it to a provider.")}</p>
          ) : (
            activePlan.slots.map((slot) => {
              const source = sourceFromKey(slot.source.key, providers);
              const slotChecks = activePlan.warnings.filter(
                (warning) => warning.slotId === slot.slotId && warning.level === "check",
              );
              const exhaustedSlot = slotChecks.some(
                (warning) => warning.kind === "quota-exhausted",
              );
              const lowSlot = slotChecks.some((warning) => warning.kind === "low-quota");
              const isSelectedSlot = selectedSlotId === slot.slotId;
              const slotQuota =
                source.provider !== null && source.provider.driver !== "deepseek"
                  ? readQuota(source.provider, slot.seat.target?.model)
                  : null;
              const balance =
                source.provider?.driver === "deepseek"
                  ? source.provider.dashboardBalance
                  : undefined;

              return (
                <div
                  key={slot.slotId}
                  className="syn-roster-slot-row"
                  data-selected={isSelectedSlot ? "" : undefined}
                  data-quota-exhausted={exhaustedSlot ? "" : undefined}
                  style={{ "--grid-port-color": source.colorVar } as CSSProperties}
                >
                  <button
                    type="button"
                    className="syn-roster-slot-btn"
                    data-roster-seat-card={slot.slotId}
                    data-quota-exhausted={exhaustedSlot ? "" : undefined}
                    aria-pressed={isSelectedSlot}
                    onClick={() => onSelectSlot?.(slot.slotId)}
                  >
                    <span className="syn-roster-slot-role">
                      <span className="syn-roster-slot-label truncate">
                        {slot.label}
                        {slot.count > 1 ? ` ×${slot.count}` : ""}
                      </span>
                      <span className="syn-roster-slot-sub truncate">
                        {slot.access} ·{" "}
                        {slot.isolation === "worktree"
                          ? t("Worktree")
                          : slot.isolation === "shared"
                            ? t("Shared checkout")
                            : t("Default isolation")}
                      </span>
                    </span>
                    <span className="syn-roster-slot-arrow" aria-hidden="true">
                      →
                    </span>
                    <span className="syn-roster-slot-target">
                      <span className="syn-roster-slot-dot" aria-hidden="true" />
                      <span className="truncate">
                        {source.label} · {slot.modelLabel}
                      </span>
                    </span>
                    <span className="syn-roster-slot-status">
                      {exhaustedSlot ? (
                        <span className="syn-grid-flag" data-tone="fail">
                          {t("Exhausted")}
                        </span>
                      ) : slotChecks.length > 0 ? (
                        <span className="syn-grid-flag" data-tone="warn">
                          {lowSlot && slotQuota?.tightest
                            ? t("{percent}% left", {
                                percent: Math.round(slotQuota.tightest.remainingPercent),
                              })
                            : t("check")}
                        </span>
                      ) : balance !== undefined ? (
                        <span className="syn-grid-flag" data-tone="cyan">
                          {formatDashboardMoney(balance.balance)}
                        </span>
                      ) : slotQuota?.tightest !== null && slotQuota?.tightest !== undefined ? (
                        <span className="syn-grid-flag" data-tone="ok">
                          {t("{percent}% left", {
                            percent: Math.round(slotQuota.tightest.remainingPercent),
                          })}
                        </span>
                      ) : (
                        <span className="syn-grid-flag">{t("Unknown")}</span>
                      )}
                    </span>
                  </button>
                  {slotChecks.length > 0 ? (
                    <button
                      type="button"
                      className="syn-roster-swap-btn"
                      data-slot-swap={slot.slotId}
                      disabled={saving}
                      onClick={() => handleCompareSlot(slot.slotId)}
                    >
                      {t("Swap")}
                    </button>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      ) : null}

      {selected !== null ? (
        <div id={`${idBase}-panel`} role="tabpanel" aria-labelledby={tabId(selectedIndex)}>
          <WaveSpecHub
            workbench={workbench}
            entry={selected}
            onStartDraft={onStartDraft}
            onCompareSlot={handleCompareSlot}
            defaultCompareSlotId={defaultCompareSlotId}
          />
        </div>
      ) : editing === null ? (
        <div data-roster-empty="" className="syn-grid-empty">
          <SynapticOctopusMark className="h-10 w-10" />
          <div className="text-sm font-semibold text-[var(--ink-primary)]">
            {t("No rosters yet")}
          </div>
          <p className="max-w-sm text-xs text-[var(--ink-muted)]">
            {t(
              "A roster names a set of provider seats. Mention one of its keywords and the orchestrating agent can fan a wave out across them.",
            )}
          </p>
          <button
            type="button"
            className="syn-grid-btn"
            data-tone="brand"
            disabled={saving}
            onClick={() => workbench.startEditing(null, NEW_ROSTER_DRAFT, null)}
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            {t("Create First Roster")}
          </button>
        </div>
      ) : null}

      {editing !== null ? (
        <div
          className="syn-roster-editor"
          data-roster-inline-editor=""
          data-dirty={dirty ? "" : undefined}
          aria-busy={saving || undefined}
          onKeyDown={handleEditorKeyDown}
        >
          <div className="syn-roster-editor-head">
            <button
              type="button"
              aria-expanded={editorOpen}
              aria-controls={`${idBase}-editor`}
              onClick={workbench.toggleEditor}
              className="syn-roster-editor-toggle"
            >
              {editorOpen ? (
                <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{editorTitle}</span>
            </button>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className="syn-grid-btn"
                disabled={saving}
                onClick={workbench.requestCancel}
              >
                {t("Cancel")}
              </button>
              <button
                ref={saveButtonRef}
                type="button"
                className="syn-grid-btn"
                data-tone="brand"
                disabled={saving || validationError !== null || !settingsLoaded}
                onClick={() => void workbench.save()}
              >
                {saving ? t("Saving...") : t("Save roster")}
              </button>
            </div>
          </div>
          {dirty ? (
            <p className="syn-grid-fine mt-1" data-roster-draft-note="">
              {t(
                "Local draft. The route preview shows it; nothing is saved or launched until you save.",
              )}
            </p>
          ) : null}
          {discardPromptOpen ? (
            <div
              role="alertdialog"
              aria-label={t("Discard unsaved roster edits")}
              className="syn-roster-discard mt-2"
            >
              <span>{t("Discard unsaved roster edits?")}</span>
              <span className="flex items-center gap-1.5">
                <button
                  ref={keepEditingRef}
                  type="button"
                  className="syn-grid-btn"
                  disabled={saving}
                  onClick={keepEditing}
                >
                  {t("Keep editing")}
                </button>
                <button
                  type="button"
                  className="syn-grid-btn"
                  data-tone="fail"
                  disabled={saving}
                  onClick={workbench.discardEdits}
                >
                  {t("Discard")}
                </button>
              </span>
            </div>
          ) : null}
          {editorOpen ? (
            <div id={`${idBase}-editor`} className="mt-3">
              <fieldset disabled={saving} className="m-0 min-w-0 border-0 p-0">
                <RosterEditor
                  draft={editing.draft}
                  providers={providers}
                  error={validationError}
                  onChange={workbench.updateDraft}
                />
              </fieldset>
            </div>
          ) : null}
          {saveError !== null ? (
            <div role="alert" className="syn-mesh-refresh-error mt-2">
              {saveError}
            </div>
          ) : null}
        </div>
      ) : null}
      {readiness}
    </section>
  );
  return (
    <div className="syn-grid-workbench-wrap">
      {panel}
      {compareOpen && comparingSlotId !== null && compareDraft !== null ? (
        <div className="syn-grid-comparison">
          <RosterAlternatives
            key={JSON.stringify([selected?.key, comparingSlotId])}
            draft={compareDraft}
            slotId={comparingSlotId}
            repoReadOnly={compareRepoReadOnly}
            repoShadowed={compareRepoShadowed}
            saving={saving}
            onSwitchToLocal={
              compareRepoShadowed && selected !== null
                ? () => workbench.selectKey(`local:${selected.roster.id}`)
                : undefined
            }
            onSelectSlot={handleCompareSlot}
            onApplyDraft={applyAlternativeDraft}
            onClose={closeCompare}
            onOpenTab={onOpenTab}
          />
        </div>
      ) : null}
    </div>
  );
}
