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
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { getT, useT } from "../../i18n/index.ts";
import { type SettingsModalTab, useCockpitStore } from "../../state/cockpitStore.ts";
import { openMissionDraft } from "../../state/constellationSelectors.ts";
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
import { planRoster } from "./gridWorkload.ts";
import { useQuotaProviders } from "./useQuotaProviders.ts";

type OpenSettingsTab = (tab: SettingsModalTab) => void;
export type StartDraft = (projectId?: string) => void;

const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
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
  readonly initialDraft: RosterDraft;
  readonly draft: RosterDraft;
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
 * Roster selection and the inline edit session. It lives above the mode switch so unsaved edits
 * survive leaving the preview; nothing here writes settings before an explicit Save.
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
    readonly draft: RosterDraft;
  } | null>(null);
  const [comparingSlotId, setComparingSlotId] = useState<string | null>(null);
  const [pendingCompareSlotId, setPendingCompareSlotId] = useState<string | null>(null);
  const compareReturnFocusRef = useRef<HTMLElement | null>(null);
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
    selected.source.kind === "local" &&
    editing.originalId === selected.roster.id;

  const restoreCompareFocus = () => {
    const previous = compareReturnFocusRef.current;
    compareReturnFocusRef.current = null;
    if (previous !== null && previous.isConnected) {
      previous.focus();
    }
  };

  const selectKey = (key: string | null) => {
    setComparingSlotId(null);
    setPendingCompareSlotId(null);
    compareReturnFocusRef.current = null;
    setSelectedKey(key);
  };

  const startEditing = (originalId: string | null, draft: RosterDraft) => {
    if (dirty) {
      setPendingCompareSlotId(null);
      setPendingEditTarget({ originalId, draft });
      setDiscardPromptOpen(true);
      return;
    }
    setSaveError(null);
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompareSlotId(null);
    setComparingSlotId(null);
    compareReturnFocusRef.current = null;
    setEditorOpen(true);
    setEditing({ originalId, initialDraft: draft, draft });
  };

  const closeEditor = () => {
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompareSlotId(null);
    setComparingSlotId(null);
    compareReturnFocusRef.current = null;
    setSaveError(null);
    setEditing(null);
  };

  const discardEdits = () => {
    const queued = pendingEditTarget;
    const queuedCompare = pendingCompareSlotId;
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompareSlotId(null);
    setComparingSlotId(null);
    setSaveError(null);
    if (queued !== null) {
      compareReturnFocusRef.current = null;
      setEditorOpen(true);
      setEditing({
        originalId: queued.originalId,
        initialDraft: queued.draft,
        draft: queued.draft,
      });
    } else {
      setEditing(null);
      if (queuedCompare !== null) {
        setComparingSlotId(queuedCompare);
      } else {
        compareReturnFocusRef.current = null;
      }
    }
  };

  const keepEditing = () => {
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompareSlotId(null);
  };

  const requestCancel = () => {
    setPendingEditTarget(null);
    setPendingCompareSlotId(null);
    if (dirty) {
      setDiscardPromptOpen(true);
      return;
    }
    closeEditor();
  };

  const compareSeat = (slotId: string) => {
    const active = globalThis.document?.activeElement;
    if (comparingSlotId === null && active instanceof HTMLElement) {
      compareReturnFocusRef.current = active;
    }
    if (editing !== null && (editsSelected || editing.originalId === null)) {
      if (!editing.draft.seats.some((seat) => seat.id === slotId)) return;
      setComparingSlotId(slotId);
      return;
    }
    if (selected === null || !selected.roster.seats.some((seat) => seat.id === slotId)) return;
    if (dirty) {
      setPendingEditTarget(null);
      setPendingCompareSlotId(slotId);
      setDiscardPromptOpen(true);
      return;
    }
    if (editing !== null) {
      setEditing(null);
    }
    setComparingSlotId(slotId);
  };

  const closeCompare = () => {
    setComparingSlotId(null);
  };

  const applyAlternativeDraft = (nextDraft: RosterDraft) => {
    if (editing !== null && (editsSelected || editing.originalId === null)) {
      setEditing((current) => (current === null ? current : { ...current, draft: nextDraft }));
      setEditorOpen(true);
      setComparingSlotId(null);
      return;
    }
    if (selected === null) return;
    if (selected.source.kind === "repo" && selected.shadowed) return;
    const initialDraft = draftFromRoster(selected.roster);
    const originalId = selected.source.kind === "local" ? selected.roster.id : null;
    setSaveError(null);
    setDiscardPromptOpen(false);
    setPendingEditTarget(null);
    setPendingCompareSlotId(null);
    setEditorOpen(true);
    setEditing({ originalId, initialDraft, draft: nextDraft });
    setComparingSlotId(null);
  };

  const save = async () => {
    if (editing === null || validationError !== null || !settingsLoaded || saving) return;
    const roster = rosterFromDraft(editing.draft);
    const latest = useCockpitStore.getState().settings?.teamRosters ?? EMPTY_ROSTERS;
    const next = upsertRoster(latest, editing.originalId, roster);
    setSaving(true);
    setSaveError(null);
    try {
      await updateSettings({ patch: { teamRosters: next } });
      closeEditor();
      setSelectedKey(`local:${roster.id}`);
    } catch (error) {
      setSaveError(errorMessageOf(error));
    } finally {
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
      setPendingEditTarget(null);
      setPendingCompareSlotId(null);
      setDiscardPromptOpen(true);
    },
    updateDraft: (draft: RosterDraft) =>
      setEditing((current) => (current === null ? current : { ...current, draft })),
    comparingSlotId,
    compareSeat,
    closeCompare,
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
  if (workbench.editsSelected || workbench.editing.originalId === null) {
    return {
      saved: workbench.editing.originalId === null ? null : saved,
      draft:
        workbench.dirty || workbench.editing.originalId === null
          ? rosterFromDraft(workbench.editing.draft)
          : null,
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
  if (workbench.editsSelected && workbench.dirty) {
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
  defaultCompareSlotId,
}: {
  readonly workbench: RosterWorkbench;
  readonly entry: RosterEntry;
  readonly onStartDraft: StartDraft | undefined;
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
            seats: t("{count} seats", { count: seatCount }),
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
          data-tone="brand"
          data-roster-use-in-draft={roster.id}
          disabled={readiness.blocked !== null}
          title={
            readiness.blocked ??
            t('Start a mission draft tagged "{keyword}"', { keyword: readiness.keyword ?? "" })
          }
          onClick={useInDraft}
        >
          <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
          {t("Use in draft")}
        </button>
        {source.kind === "local" ? (
          <button
            type="button"
            className="syn-grid-btn"
            onClick={() => workbench.startEditing(roster.id, draftFromRoster(roster))}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Edit Roster")}
          </button>
        ) : entry.shadowed ? null : (
          <button
            type="button"
            className="syn-grid-btn"
            data-roster-override={roster.id}
            title={t("Copy into a local roster with the same ID, which then overrides this one")}
            onClick={() => workbench.startEditing(null, draftFromRoster(roster))}
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Override locally")}
          </button>
        )}
        {defaultCompareSlotId !== null ? (
          <button
            type="button"
            className="syn-grid-btn"
            data-roster-compare={defaultCompareSlotId}
            aria-expanded={workbench.comparingSlotId !== null}
            onClick={() => workbench.compareSeat(defaultCompareSlotId)}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Compare alternatives")}
          </button>
        ) : null}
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
 * Roster rail: pick a roster, act on it, edit it in place and read its readiness. Tabs follow the
 * vertical tabs pattern with one tab stop; arrows select as they move.
 */
export function RosterArchitectPanel({
  workbench,
  onOpenTab,
  onStartDraft,
  readiness,
}: {
  readonly workbench: RosterWorkbench;
  readonly onOpenTab: OpenSettingsTab;
  readonly onStartDraft?: StartDraft | undefined;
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
  const providers = useQuotaProviders(reportedProviders);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const prevCompareOpenRef = useRef(false);
  const idBase = useId();
  const tabId = (index: number) => `${idBase}-tab-${index}`;

  const editingPreview = editing !== null && (editsSelected || editing.originalId === null);
  const compareDraft = editingPreview
    ? editing.draft
    : selected !== null
      ? draftFromRoster(selected.roster)
      : null;
  const compareRepoReadOnly =
    !editingPreview && selected !== null && selected.source.kind === "repo";
  const compareRepoShadowed = compareRepoReadOnly && selected.shadowed;
  const compareOpen = comparingSlotId !== null && compareDraft !== null;

  const defaultCompareSlotId = useMemo(() => {
    if (compareDraft === null || compareDraft.seats.length === 0) return null;
    const plan = planRoster(rosterFromDraft(compareDraft), providers, t);
    const warned = plan.warnings.find((warning) => warning.level === "check");
    return warned?.slotId ?? compareDraft.seats[0]?.id ?? null;
  }, [compareDraft, providers, t]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prevents focus falling to body when the trigger that opened Compare unmounted
  useEffect(() => {
    if (prevCompareOpenRef.current && !compareOpen) {
      workbench.restoreCompareFocus();
      const doc = globalThis.document;
      const active = doc?.activeElement ?? null;
      if (active === null || active === doc?.body) {
        saveButtonRef.current?.focus();
      }
    }
    prevCompareOpenRef.current = compareOpen;
  }, [compareOpen, workbench]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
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
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const state = useCockpitStore.getState();
      if (
        state.settingsModalOpen ||
        state.addProjectModalOpen ||
        state.commandPaletteOpen ||
        state.attentionInboxOpen ||
        state.navOverlayOpen ||
        state.saveRosterTarget !== null
      ) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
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
  ]);

  // Layer-local Escape: consumed here so the App arbiter does not also leave the Grid lens.
  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "Escape" ||
      hudSelectOwnsEscape(event.target) ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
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

  const rail = (
    <section
      className="syn-grid-panel syn-grid-rail-panel"
      aria-label={t("Roster architect")}
      data-roster-architect=""
    >
      <header className="syn-grid-panel-head">
        <div className="min-w-0">
          <h2 className="syn-grid-eyebrow">{t("Roster architect")}</h2>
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
            onClick={() => workbench.startEditing(null, NEW_ROSTER_DRAFT)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("New Roster")}
          </button>
          <button type="button" className="syn-grid-btn" onClick={() => onOpenTab("teams")}>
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
            const edited =
              dirty && entry.source.kind === "local" && editing?.originalId === entry.roster.id;
            return (
              <button
                key={entry.key}
                id={tabId(index)}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls={`${idBase}-panel`}
                tabIndex={isSelected ? 0 : -1}
                data-roster-tab={entry.roster.id}
                data-roster-source={entry.source.kind}
                data-roster-edited={edited ? "" : undefined}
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
                <span className="syn-roster-tab-name">{entry.roster.name}</span>
                {edited ? <span className="syn-roster-source-badge">{t("edited")}</span> : null}
                {entry.source.kind === "repo" ? (
                  <span className="syn-roster-source-badge">
                    {entry.shadowed ? t("shadowed") : "hobotnica.json"}
                  </span>
                ) : null}
                <span className="syn-roster-tab-count tabular-nums">
                  {rosterSeatCount(entry.roster)}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {selected !== null ? (
        <div id={`${idBase}-panel`} role="tabpanel" aria-labelledby={tabId(selectedIndex)}>
          <WaveSpecHub
            workbench={workbench}
            entry={selected}
            onStartDraft={onStartDraft}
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
            onClick={() => workbench.startEditing(null, NEW_ROSTER_DRAFT)}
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
              <button type="button" className="syn-grid-btn" onClick={workbench.requestCancel}>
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
                  onClick={keepEditing}
                >
                  {t("Keep editing")}
                </button>
                <button
                  type="button"
                  className="syn-grid-btn"
                  data-tone="fail"
                  onClick={workbench.discardEdits}
                >
                  {t("Discard")}
                </button>
              </span>
            </div>
          ) : null}
          {editorOpen ? (
            <div id={`${idBase}-editor`} className="mt-3">
              <RosterEditor
                draft={editing.draft}
                providers={providers}
                error={validationError}
                onChange={workbench.updateDraft}
              />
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
    <>
      <div className="syn-grid-rail">{rail}</div>{" "}
      {compareOpen && comparingSlotId !== null && compareDraft !== null ? (
        <div className="syn-grid-comparison">
          <RosterAlternatives
            key={JSON.stringify([selected?.key, comparingSlotId])}
            draft={compareDraft}
            slotId={comparingSlotId}
            repoReadOnly={compareRepoReadOnly}
            repoShadowed={compareRepoShadowed}
            onSwitchToLocal={
              compareRepoShadowed && selected !== null
                ? () => workbench.selectKey(`local:${selected.roster.id}`)
                : undefined
            }
            onSelectSlot={compareSeat}
            onApplyDraft={applyAlternativeDraft}
            onClose={closeCompare}
            onOpenTab={onOpenTab}
          />
        </div>
      ) : null}
    </>
  );
}
