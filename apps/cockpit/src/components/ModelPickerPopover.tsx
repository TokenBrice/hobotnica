import type {
  WireModelSelection,
  WireProviderInteractionMode,
  WireProviderOptionDescriptor,
  WireProviderOptionSelection,
  WireProviderStatus,
  WireServerProviderModel,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, ChevronRight, Search, Sparkles, Star, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useLanguage, useT, type Translator } from "../i18n/index.ts";
import type { PaneDestination } from "./ModelPicker.tsx";
import { getAvailableModelsForProvider, isImeKeyEvent } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  describeModelDisplay,
  localizeOptionLabel,
  type ModelDisplay,
} from "../state/modelDisplay.ts";
import {
  applyUltrathinkOption,
  CANONICAL_PROVIDER_META,
  findEffortDescriptor,
  formatModelEffortLabel,
  getOptionValue,
  INTERACTION_MODE_OPTIONS,
  isUltrathinkActive,
  resolveModelOptionDescriptors,
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
  selectProviderQuotaWindows,
  setOptionValue,
  type CanonicalProviderKey,
} from "../state/providerOptions.ts";
import { modelPickerDigit, placeModelPickerPanel } from "./modelPickerLayout.ts";
import { ProviderIcon, resolveProviderIconKey } from "./ProviderIcons.tsx";
import { QuotaMicroBars } from "./QuotaMicroBars.tsx";
import "../styles/kbd.css";
import "../styles/model-picker.css";

const FAVORITES_RAIL_ID = "__favorites__";
const QUICK_SELECT_SLOTS = 9;
const CANONICAL_RAIL_ORDER: ReadonlyArray<CanonicalProviderKey> = [
  "codex",
  "claude",
  "gemini",
  "glm",
  "grok",
  "deepseek",
];

const supportsPopover = () =>
  typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";

export interface ModelPickerPopoverProps {
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly modelSelection: WireModelSelection | null;
  readonly interactionMode: WireProviderInteractionMode;
  readonly cwd?: string | null | undefined;
  readonly align: "left" | "right";
  readonly placement: "top" | "bottom";
  readonly destination?: PaneDestination | undefined;
  readonly ultrathinkEnabled?: boolean | undefined;
  readonly onToggleUltrathink?: (() => void) | undefined;
  readonly onSelectModel: (next: WireModelSelection) => void;
  readonly onChangeInteractionMode?: ((mode: WireProviderInteractionMode) => void) | undefined;
  readonly onClose: (options?: { readonly restoreFocus?: boolean }) => void;
}

function parsePaneSlot(raw: string | undefined): 1 | 2 | 3 | undefined {
  return raw === "1" ? 1 : raw === "2" ? 2 : raw === "3" ? 3 : undefined;
}

type ProviderHealth = "ready" | "attention" | "fault" | "off";

interface RailEntry {
  readonly id: string;
  readonly canonicalKey: CanonicalProviderKey | "custom";
  readonly label: string;
  readonly provider: WireProviderStatus;
  readonly accentColor: string;
  readonly health: ProviderHealth;
  readonly title: string;
}

interface PickerModelRow {
  readonly key: string;
  readonly provider: WireProviderStatus;
  readonly providerId: string;
  readonly providerIconKey: CanonicalProviderKey | "custom";
  readonly providerLabel: string;
  readonly model: WireServerProviderModel;
  readonly display: ModelDisplay;
  readonly isSelected: boolean;
  readonly isFavorite: boolean;
  readonly isLegacy: boolean;
}

function rowKeyFor(providerId: string, modelSlug: string): string {
  return `${providerId}\u0000${modelSlug}`;
}

function getProviderCanonicalKey(provider: WireProviderStatus): CanonicalProviderKey | "custom" {
  const fromIdentity = resolveProviderIdentityMeta(provider.driver, provider.instanceId).key;
  if (fromIdentity !== "custom") return fromIdentity;
  return resolveProviderIconKey(null, provider.displayName);
}

function getProviderLabel(
  provider: WireProviderStatus,
  canonicalKey: CanonicalProviderKey | "custom",
): string {
  if (provider.displayName && provider.displayName.trim().length > 0) {
    return provider.displayName.trim();
  }
  if (canonicalKey === "glm") return "GLM (Z.AI)";
  if (canonicalKey !== "custom") return CANONICAL_PROVIDER_META[canonicalKey].label;
  return provider.instanceId;
}

function getProviderAccentColor(
  provider: WireProviderStatus,
  canonicalKey: CanonicalProviderKey | "custom",
): string {
  if (provider.accentColor && provider.accentColor.trim().length > 0) {
    return provider.accentColor;
  }
  if (canonicalKey !== "custom") {
    return CANONICAL_PROVIDER_META[canonicalKey].colorVar;
  }
  return "var(--ink-primary)";
}

function getProviderRailHealth(
  provider: WireProviderStatus,
  label: string,
  t: Translator,
): { readonly health: ProviderHealth; readonly title: string } {
  if (!provider.enabled || provider.status === "disabled") {
    return { health: "off", title: t("{label}: Disabled", { label }) };
  }
  if (
    provider.status === "error" ||
    !provider.installed ||
    provider.availability === "unavailable"
  ) {
    const detail =
      provider.unavailableReason ??
      provider.message ??
      (!provider.installed ? t("CLI not installed") : t("Unavailable"));
    return { health: "fault", title: `${label}: ${detail}` };
  }
  if (provider.auth.status === "unauthenticated" || provider.status === "warning") {
    const detail =
      provider.message ??
      (provider.auth.status === "unauthenticated" ? t("Authentication required") : t("Warning"));
    return { health: "attention", title: `${label}: ${detail}` };
  }
  return { health: "ready", title: label };
}

/**
 * Drops stale options that are invalid for the destination model's descriptors while preserving
 * compatible user overrides within the same provider.
 */
export function sanitizeModelOptionsForTarget(input: {
  readonly sourceOptions: ReadonlyArray<WireProviderOptionSelection> | undefined;
  readonly targetDescriptors: ReadonlyArray<WireProviderOptionDescriptor>;
  readonly sameProvider: boolean;
}): ReadonlyArray<WireProviderOptionSelection> | undefined {
  if (!input.sameProvider || !input.sourceOptions || input.sourceOptions.length === 0) {
    return undefined;
  }
  if (input.targetDescriptors.length === 0) {
    return undefined;
  }
  const sanitized: WireProviderOptionSelection[] = [];
  for (const entry of input.sourceOptions) {
    const descriptor = input.targetDescriptors.find((desc) => desc.id === entry.id);
    if (!descriptor) continue;
    if (descriptor.type === "boolean") {
      if (typeof entry.value === "boolean") {
        sanitized.push({ id: descriptor.id, value: entry.value });
      }
      continue;
    }
    if (typeof entry.value !== "string") continue;
    if (entry.value === "ultrathink" || descriptor.promptInjectedValues?.includes(entry.value)) {
      continue;
    }
    if (descriptor.options.some((opt) => opt.id === entry.value)) {
      sanitized.push({ id: descriptor.id, value: entry.value });
    }
  }
  return sanitized.length > 0 ? sanitized : undefined;
}

function getVisibleSelectChoices(
  descriptor: Extract<WireProviderOptionDescriptor, { readonly type: "select" }>,
) {
  const promptInjected = new Set(descriptor.promptInjectedValues ?? []);
  return descriptor.options.filter(
    (choice) => choice.id !== "ultrathink" && !promptInjected.has(choice.id),
  );
}

function selectChoices(
  descriptor: Extract<WireProviderOptionDescriptor, { readonly type: "select" }>,
  currentValue: unknown,
) {
  const visibleChoices = getVisibleSelectChoices(descriptor);
  const defaultChoiceId =
    visibleChoices.find((choice) => choice.isDefault)?.id ??
    visibleChoices.find((choice) => choice.id === descriptor.currentValue)?.id ??
    visibleChoices[0]?.id;
  const activeChoice =
    visibleChoices.find((choice) => choice.id === currentValue) ??
    visibleChoices.find((choice) => choice.id === defaultChoiceId);
  return { visibleChoices, defaultChoiceId, activeChoice };
}

function EffortDial({
  row,
  descriptor,
  options,
}: {
  readonly row: PickerModelRow;
  readonly descriptor: Extract<WireProviderOptionDescriptor, { readonly type: "select" }>;
  readonly options: ReadonlyArray<WireProviderOptionSelection> | undefined;
}) {
  const t = useT("composer");
  const { visibleChoices, activeChoice } = selectChoices(
    descriptor,
    getOptionValue(options, descriptor.id),
  );
  if (!activeChoice || visibleChoices.length < 2 || visibleChoices.length > 16) return null;
  const step = visibleChoices.indexOf(activeChoice) + 1;
  const pitch = 270 / visibleChoices.length;
  return (
    <div className="mp-visual" aria-hidden="true">
      <div
        className="mp-dial"
        style={
          {
            "--mp-dial-accent": getProviderAccentColor(row.provider, row.providerIconKey),
          } as CSSProperties
        }
      >
        <svg viewBox="0 0 352 150" fill="none" stroke="currentColor">
          <path
            d="M0 51H43L69 77H105M0 60H42L68 86H110M247 77H283L309 51H352M242 86H284L310 60H352"
            opacity=".5"
          />
          <path
            d="M16 68h20l27 27h50m126 0h50l27-27h20"
            stroke="var(--accent-brand)"
            strokeWidth="1.5"
          />
          <circle cx="176" cy="73" r="69" strokeDasharray="1 4" opacity=".5" />
          <circle cx="176" cy="73" r="64" strokeDasharray="60 12 16 34" opacity=".8" />
          <circle cx="176" cy="73" r="46" strokeDasharray="1 4" strokeWidth="5" opacity=".75" />
          <circle cx="176" cy="73" r="37" stroke="var(--mp-dial-accent)" opacity=".5" />
          <path d="M143 73 159 45H193L209 73 193 101H159Z" fill="var(--surface-rail)" />
          {visibleChoices.map((choice, index) => (
            <circle
              key={choice.id}
              cx="176"
              cy="73"
              r="55"
              pathLength="360"
              transform={`rotate(${137 + pitch * index} 176 73)`}
              strokeDasharray={`${pitch - 4} 360`}
              strokeWidth={index + 1 === step ? 11 : 6}
              opacity={index < step ? 1 : 0.19}
              stroke={
                index + 1 === step
                  ? "var(--ink-primary)"
                  : index < step
                    ? "var(--mp-signal, var(--syn-cyan))"
                    : "currentColor"
              }
            />
          ))}
        </svg>
        <span className="mp-dial-mark">
          <ProviderIcon
            provider={resolveProviderIdentityKey(row.provider.driver, row.provider.instanceId)}
            providerName={row.provider.displayName}
            colored
            size={25}
          />
        </span>
        <span className="mp-dial-value">
          <b>{localizeOptionLabel(activeChoice.label, t)}</b> {step}/{visibleChoices.length}
        </span>
      </div>
    </div>
  );
}

function matchesSearchQuery(row: PickerModelRow, tokens: ReadonlyArray<string>): boolean {
  const canonicalAliases =
    row.providerIconKey === "glm"
      ? "glm z.ai zai"
      : row.providerIconKey === "gemini"
        ? "gemini antigravity"
        : row.providerIconKey !== "custom"
          ? CANONICAL_PROVIDER_META[row.providerIconKey].label.toLowerCase()
          : "";
  const haystack = [
    row.display.searchText,
    row.model.subProvider ?? "",
    row.providerLabel,
    row.provider.instanceId,
    row.provider.driver,
    canonicalAliases,
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function ModelPickerPopover({
  providers,
  modelSelection,
  interactionMode,
  cwd,
  align,
  placement,
  destination,
  ultrathinkEnabled,
  onToggleUltrathink,
  onSelectModel,
  onChangeInteractionMode,
  onClose,
}: ModelPickerPopoverProps) {
  const t = useT("composer");
  const tNav = useT("navigation");
  const language = useLanguage();
  const favorites = useCockpitStore((state) => state.settings?.favorites ?? null);
  const toggleModelFavorite = useCockpitStore((state) => state.toggleModelFavorite);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const railButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const optionsContainerRef = useRef<HTMLElement | null>(null);
  const pickerId = useId();
  const listboxId = `${pickerId}-listbox`;
  const optionId = (visibleIndex: number) => `${pickerId}-option-${visibleIndex}`;

  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [legacyExpandedOverride, setLegacyExpandedOverride] = useState<boolean | null>(null);
  const [draftSplitSlot, setDraftSplitSlot] = useState<1 | 2 | 3 | undefined>(undefined);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- promotes the dialog to the top layer and pins it to the trigger while panes scroll, the window resizes or the content changes size
  useLayoutEffect(() => {
    const panel = popoverRef.current;
    const anchor = panel?.parentElement;
    if (!panel || !anchor) return;
    if (destination === undefined) {
      const splitDraft = panel.closest<HTMLElement>('[data-chat-pane="draft"][data-split]');
      setDraftSplitSlot(parsePaneSlot(splitDraft?.dataset.paneNumber));
    } else {
      setDraftSplitSlot(undefined);
    }
    if (panel.hasAttribute("popover")) {
      try {
        panel.showPopover();
      } catch {
        // Already shown, or detached mid-transition; fixed positioning still applies.
      }
    }
    const place = () => {
      const viewport = {
        width: globalThis.window?.innerWidth ?? 0,
        height: globalThis.window?.innerHeight ?? 0,
      };
      if (viewport.width <= 0 || viewport.height <= 0) return;
      const appliedMaxHeight = panel.style.maxHeight;
      panel.style.maxHeight = "";
      const natural = panel.getBoundingClientRect();
      panel.style.maxHeight = appliedMaxHeight;
      if (natural.width <= 0 || natural.height <= 0) return;
      const next = placeModelPickerPanel(
        anchor.getBoundingClientRect(),
        viewport,
        { width: natural.width, height: natural.height },
        placement,
        align,
      );
      panel.style.top = `${next.top}px`;
      panel.style.left = `${next.left}px`;
      panel.style.maxHeight = next.maxHeight === null ? "" : `${next.maxHeight}px`;
      panel.style.setProperty("--mp-tether-x", `${next.tetherX}px`);
      panel.dataset.side = next.side;
    };
    place();
    const handleScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !panel.contains(event.target)) place();
    };
    const observer =
      typeof globalThis.ResizeObserver !== "undefined"
        ? new globalThis.ResizeObserver(place)
        : null;
    observer?.observe(panel);
    globalThis.window?.addEventListener("resize", place);
    globalThis.document?.addEventListener("scroll", handleScroll, true);
    return () => {
      observer?.disconnect();
      if (panel.isConnected && panel.hasAttribute("popover")) {
        try {
          panel.hidePopover?.();
        } catch {
          // Detach or `<Activity mode="hidden">` can close the top-layer popover before cleanup.
        }
      }
      globalThis.window?.removeEventListener("resize", place);
      globalThis.document?.removeEventListener("scroll", handleScroll, true);
    };
  }, [align, destination, placement]);

  const favoriteKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const fav of favorites ?? []) {
      set.add(rowKeyFor(fav.provider, fav.model));
    }
    return set;
  }, [favorites]);

  const railEntries = useMemo<ReadonlyArray<RailEntry>>(() => {
    const groupedByCanonical = new Map<CanonicalProviderKey, WireProviderStatus[]>();
    const customProviders: WireProviderStatus[] = [];

    for (const provider of providers) {
      const canonicalKey = getProviderCanonicalKey(provider);
      if (canonicalKey === "custom") {
        customProviders.push(provider);
        continue;
      }
      const list = groupedByCanonical.get(canonicalKey) ?? [];
      list.push(provider);
      groupedByCanonical.set(canonicalKey, list);
    }

    const toEntry = (
      provider: WireProviderStatus,
      canonicalKey: CanonicalProviderKey | "custom",
    ): RailEntry => {
      const label = getProviderLabel(provider, canonicalKey);
      return {
        id: provider.instanceId,
        canonicalKey,
        label,
        provider,
        accentColor: getProviderAccentColor(provider, canonicalKey),
        ...getProviderRailHealth(provider, label, t),
      };
    };

    const entries: RailEntry[] = [];
    for (const key of CANONICAL_RAIL_ORDER) {
      for (const provider of groupedByCanonical.get(key) ?? []) {
        entries.push(toEntry(provider, key));
      }
    }
    for (const provider of customProviders) {
      entries.push(toEntry(provider, "custom"));
    }
    return entries;
  }, [providers, t]);

  const allProviderRowsByInstance = useMemo(() => {
    const map = new Map<string, ReadonlyArray<PickerModelRow>>();
    for (const entry of railEntries) {
      const provider = entry.provider;
      const models = getAvailableModelsForProvider(provider, cwd);
      const rows: PickerModelRow[] = models.map((model) => {
        const key = rowKeyFor(provider.instanceId, model.slug);
        return {
          key,
          provider,
          providerId: provider.instanceId,
          providerIconKey: entry.canonicalKey,
          providerLabel: entry.label,
          model,
          display: describeModelDisplay(model, language),
          isSelected:
            modelSelection?.instanceId === provider.instanceId &&
            modelSelection?.model === model.slug,
          isFavorite: favoriteKeySet.has(key),
          isLegacy: Boolean(model.isLegacy),
        };
      });
      map.set(provider.instanceId, rows);
    }
    return map;
  }, [
    cwd,
    favoriteKeySet,
    language,
    modelSelection?.instanceId,
    modelSelection?.model,
    railEntries,
  ]);

  const pickableFavoriteRows = useMemo<ReadonlyArray<PickerModelRow>>(() => {
    if (!favorites || favorites.length === 0) return [];
    const seen = new Set<string>();
    const rows: PickerModelRow[] = [];
    for (const fav of favorites) {
      const key = rowKeyFor(fav.provider, fav.model);
      if (seen.has(key)) continue;
      const providerRows = allProviderRowsByInstance.get(fav.provider);
      if (!providerRows) continue;
      const match = providerRows.find(
        (candidate) =>
          candidate.model.slug === fav.model &&
          candidate.provider.enabled &&
          candidate.provider.status !== "disabled",
      );
      if (match) {
        seen.add(key);
        rows.push(match);
      }
    }
    return rows;
  }, [allProviderRowsByInstance, favorites]);

  const activeRow = useMemo<PickerModelRow | null>(() => {
    if (!modelSelection) return null;
    const rows = allProviderRowsByInstance.get(modelSelection.instanceId);
    return rows?.find((row) => row.model.slug === modelSelection.model) ?? null;
  }, [allProviderRowsByInstance, modelSelection]);

  const [activeRailId, setActiveRailId] = useState<string>(() => {
    if (pickableFavoriteRows.length > 0) {
      return FAVORITES_RAIL_ID;
    }
    if (
      modelSelection?.instanceId &&
      railEntries.some((entry) => entry.id === modelSelection.instanceId)
    ) {
      return modelSelection.instanceId;
    }
    const firstEnabled = railEntries.find(
      (entry) => entry.provider.enabled && entry.provider.status !== "disabled",
    );
    return firstEnabled?.id ?? railEntries[0]?.id ?? FAVORITES_RAIL_ID;
  });

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isSearching = normalizedQuery.length > 0;
  const isFavoritesView = !isSearching && activeRailId === FAVORITES_RAIL_ID;
  const selectedRailEntry =
    activeRailId === FAVORITES_RAIL_ID
      ? null
      : (railEntries.find((entry) => entry.id === activeRailId) ?? null);
  const browsedProvider = selectedRailEntry?.provider ?? null;

  const currentProviderRows = useMemo<ReadonlyArray<PickerModelRow>>(() => {
    if (!browsedProvider) return [];
    return allProviderRowsByInstance.get(browsedProvider.instanceId) ?? [];
  }, [allProviderRowsByInstance, browsedProvider]);

  const providerSplitRows = useMemo(() => {
    const primary: PickerModelRow[] = [];
    const legacy: PickerModelRow[] = [];
    for (const row of currentProviderRows) {
      if (row.isLegacy) {
        legacy.push(row);
      } else {
        primary.push(row);
      }
    }
    if (primary.length === 0) {
      return { primary: currentProviderRows, legacy: [] as ReadonlyArray<PickerModelRow> };
    }
    return { primary, legacy };
  }, [currentProviderRows]);

  const activeSelectionIsLegacy = useMemo(
    () => providerSplitRows.legacy.some((row) => row.isSelected),
    [providerSplitRows.legacy],
  );
  const legacyExpanded = legacyExpandedOverride ?? activeSelectionIsLegacy;

  const providerActionNotice = useMemo<{
    readonly title: string;
    readonly detail: string;
    readonly replaceList: boolean;
  } | null>(() => {
    if (isSearching || activeRailId === FAVORITES_RAIL_ID || !browsedProvider) return null;
    const label = selectedRailEntry?.label ?? browsedProvider.instanceId;
    if (!browsedProvider.enabled || browsedProvider.status === "disabled") {
      return {
        title: t("{provider} is disabled", { provider: label }),
        detail:
          browsedProvider.message ??
          t("Enable {provider} in Provider Settings to select models from this provider.", {
            provider: label,
          }),
        replaceList: true,
      };
    }
    if (browsedProvider.auth.status === "unauthenticated") {
      return {
        title: t("{provider} needs authentication", { provider: label }),
        detail:
          browsedProvider.message ??
          browsedProvider.unavailableReason ??
          t("Sign in to {provider} in Provider Settings to run prompts.", { provider: label }),
        replaceList: currentProviderRows.length === 0,
      };
    }
    if (currentProviderRows.length === 0) {
      return {
        title: t("No {provider} models available", { provider: label }),
        detail:
          browsedProvider.unavailableReason ??
          browsedProvider.message ??
          t("Check {provider} configuration or refresh models in Provider Settings.", {
            provider: label,
          }),
        replaceList: true,
      };
    }
    return null;
  }, [
    activeRailId,
    browsedProvider,
    currentProviderRows.length,
    isSearching,
    selectedRailEntry?.label,
    t,
  ]);

  const visibleRows = useMemo<ReadonlyArray<PickerModelRow>>(() => {
    if (isSearching) {
      const tokens = normalizedQuery.split(/\s+/u).filter(Boolean);
      const nonLegacyMatches: PickerModelRow[] = [];
      const legacyMatches: PickerModelRow[] = [];
      for (const entry of railEntries) {
        if (!entry.provider.enabled || entry.provider.status === "disabled") {
          continue;
        }
        const rows = allProviderRowsByInstance.get(entry.provider.instanceId) ?? [];
        for (const row of rows) {
          if (!matchesSearchQuery(row, tokens)) continue;
          if (row.isLegacy) {
            legacyMatches.push(row);
          } else {
            nonLegacyMatches.push(row);
          }
        }
      }
      return [...nonLegacyMatches, ...legacyMatches];
    }

    if (activeRailId === FAVORITES_RAIL_ID) {
      return pickableFavoriteRows;
    }

    if (providerActionNotice?.replaceList) {
      return [];
    }

    if (providerSplitRows.legacy.length > 0 && legacyExpanded) {
      return [...providerSplitRows.primary, ...providerSplitRows.legacy];
    }
    return providerSplitRows.primary;
  }, [
    activeRailId,
    allProviderRowsByInstance,
    isSearching,
    legacyExpanded,
    normalizedQuery,
    pickableFavoriteRows,
    providerActionNotice?.replaceList,
    providerSplitRows.legacy,
    providerSplitRows.primary,
    railEntries,
  ]);

  const effectiveHighlightedRow = useMemo<PickerModelRow | null>(() => {
    if (highlightedKey !== null) {
      const match = visibleRows.find((row) => row.key === highlightedKey);
      if (match) return match;
    }
    return visibleRows.find((row) => row.isSelected) ?? visibleRows[0] ?? null;
  }, [highlightedKey, visibleRows]);

  const previewRow = effectiveHighlightedRow ?? activeRow;

  const previewOptionDescriptors = useMemo(
    () =>
      previewRow
        ? resolveModelOptionDescriptors(
            previewRow.provider,
            previewRow.model.slug,
            cwd ?? undefined,
          )
        : [],
    [cwd, previewRow],
  );

  const previewSupportsUltrathink =
    previewRow !== null &&
    (previewRow.providerIconKey === "claude" ||
      previewOptionDescriptors.some(
        (descriptor) =>
          descriptor.type === "select" &&
          (descriptor.promptInjectedValues?.includes("ultrathink") ||
            descriptor.options.some((opt) => opt.id === "ultrathink")),
      ));

  const quotaProvider = previewRow?.provider ?? browsedProvider ?? null;
  const quotaWindows = useMemo(
    () => selectProviderQuotaWindows(quotaProvider, previewRow?.model.slug),
    [quotaProvider, previewRow?.model.slug],
  );

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of visibleRows) {
      counts.set(row.model.name, (counts.get(row.model.name) ?? 0) + 1);
    }
    return counts;
  }, [visibleRows]);

  const commitModelSelection = useCallback(
    (row: PickerModelRow, options?: { readonly close?: boolean }) => {
      const targetDescriptors = resolveModelOptionDescriptors(
        row.provider,
        row.model.slug,
        cwd ?? undefined,
      );
      const sameProvider = modelSelection?.instanceId === row.providerId;
      const sanitizedOptions = sanitizeModelOptionsForTarget({
        sourceOptions: modelSelection?.options,
        targetDescriptors,
        sameProvider,
      });
      onSelectModel({
        instanceId: row.providerId,
        model: row.model.slug,
        ...(sanitizedOptions ? { options: sanitizedOptions } : {}),
      });
      if (options?.close !== false) {
        onClose({ restoreFocus: true });
      }
    },
    [cwd, modelSelection?.instanceId, modelSelection?.options, onClose, onSelectModel],
  );

  const handlePreviewOptionChange = useCallback(
    (optionId: string, nextValue: string | boolean) => {
      if (!previewRow) return;
      const sameProvider = modelSelection?.instanceId === previewRow.providerId;
      const baseOptions = previewRow.isSelected
        ? modelSelection?.options
        : sanitizeModelOptionsForTarget({
            sourceOptions: modelSelection?.options,
            targetDescriptors: previewOptionDescriptors,
            sameProvider,
          });
      onSelectModel({
        instanceId: previewRow.providerId,
        model: previewRow.model.slug,
        options: setOptionValue(baseOptions, optionId, nextValue),
      });
    },
    [
      modelSelection?.instanceId,
      modelSelection?.options,
      onSelectModel,
      previewOptionDescriptors,
      previewRow,
    ],
  );

  const previewUltrathinkActive =
    previewRow !== null &&
    ((previewRow.isSelected && Boolean(ultrathinkEnabled)) ||
      (previewRow.isSelected &&
        isUltrathinkActive(modelSelection?.options, previewOptionDescriptors)));

  const handlePreviewUltrathinkToggle = useCallback(() => {
    if (!previewRow) return;
    if (previewRow.isSelected && onToggleUltrathink) {
      onToggleUltrathink();
      return;
    }
    const nextEnabled = !previewUltrathinkActive;
    const sameProvider = modelSelection?.instanceId === previewRow.providerId;
    const baseOptions = previewRow.isSelected
      ? modelSelection?.options
      : sanitizeModelOptionsForTarget({
          sourceOptions: modelSelection?.options,
          targetDescriptors: previewOptionDescriptors,
          sameProvider,
        });
    onSelectModel({
      instanceId: previewRow.providerId,
      model: previewRow.model.slug,
      options: applyUltrathinkOption(baseOptions, nextEnabled, previewOptionDescriptors),
    });
  }, [
    modelSelection?.instanceId,
    modelSelection?.options,
    onSelectModel,
    onToggleUltrathink,
    previewOptionDescriptors,
    previewRow,
    previewUltrathinkActive,
  ]);

  const handleOpenProviderSettings = useCallback(() => {
    onClose();
    openSettingsModal("providers");
  }, [onClose, openSettingsModal]);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  useEffect(() => {
    // While open the picker owns every Ctrl+1–9, even past its rows, so pane shortcuts that listen
    // in the bubble phase never fire behind it.
    const handleQuickSelect = (event: KeyboardEvent) => {
      const digit = modelPickerDigit(event);
      if (digit === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const targetRow = visibleRows[digit - 1];
      if (targetRow) commitModelSelection(targetRow, { close: true });
    };
    globalThis.window?.addEventListener("keydown", handleQuickSelect, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleQuickSelect, true);
    };
  }, [commitModelSelection, visibleRows]);

  const allRailIds = useMemo(
    () => [FAVORITES_RAIL_ID, ...railEntries.map((entry) => entry.id)],
    [railEntries],
  );

  const selectRailTab = useCallback((railId: string) => {
    setActiveRailId(railId);
    setSearchQuery("");
    setHighlightedKey(null);
    setLegacyExpandedOverride(null);
  }, []);

  const focusRailItem = useCallback(
    (railId: string) => {
      const target = railButtonsRef.current.get(railId) ?? railButtonsRef.current.get(activeRailId);
      target?.focus();
    },
    [activeRailId],
  );

  const focusFirstOptionButton = useCallback(() => {
    const firstOption = optionsContainerRef.current?.querySelector<HTMLButtonElement>("button");
    firstOption?.focus();
  }, []);

  const moveHighlight = useCallback(
    (delta: 1 | -1) => {
      if (visibleRows.length === 0) return;
      const currentIndex = effectiveHighlightedRow
        ? visibleRows.findIndex((row) => row.key === effectiveHighlightedRow.key)
        : -1;
      const nextIndex =
        currentIndex < 0
          ? delta === 1
            ? 0
            : visibleRows.length - 1
          : (currentIndex + delta + visibleRows.length) % visibleRows.length;
      const nextRow = visibleRows[nextIndex];
      if (!nextRow) return;
      setHighlightedKey(nextRow.key);
      const rowElement = listContainerRef.current?.querySelector<HTMLElement>(
        `[data-model-index="${nextIndex}"]`,
      );
      rowElement?.scrollIntoView?.({ block: "nearest" });
    },
    [effectiveHighlightedRow, visibleRows],
  );

  const handleRailKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const currentIndex = allRailIds.indexOf(activeRailId);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        currentIndex < 0 ? 0 : (currentIndex + delta + allRailIds.length) % allRailIds.length;
      const nextRailId = allRailIds[nextIndex];
      if (nextRailId) {
        selectRailTab(nextRailId);
        focusRailItem(nextRailId);
      }
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      searchInputRef.current?.focus();
    }
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeKeyEvent(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveHighlight(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(-1);
      return;
    }
    if (event.key === "Enter" && effectiveHighlightedRow) {
      event.preventDefault();
      setHighlightedKey(effectiveHighlightedRow.key);
      commitModelSelection(effectiveHighlightedRow, { close: false });
      return;
    }
    if (
      effectiveHighlightedRow &&
      ((event.key === "*" && !event.ctrlKey && !event.metaKey && !event.altKey) ||
        ((event.altKey || event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s"))
    ) {
      event.preventDefault();
      void toggleModelFavorite(
        effectiveHighlightedRow.providerId,
        effectiveHighlightedRow.model.slug,
        !effectiveHighlightedRow.isFavorite,
      ).catch(() => undefined);
      return;
    }
    if (
      event.key === "ArrowLeft" &&
      event.currentTarget.selectionStart === 0 &&
      event.currentTarget.selectionEnd === 0
    ) {
      event.preventDefault();
      focusRailItem(activeRailId);
      return;
    }
    if (
      event.key === "ArrowRight" &&
      event.currentTarget.selectionStart === event.currentTarget.value.length &&
      event.currentTarget.selectionEnd === event.currentTarget.value.length
    ) {
      const hasOptions = Boolean(optionsContainerRef.current?.querySelector("button"));
      if (hasOptions) {
        event.preventDefault();
        focusFirstOptionButton();
      }
    }
  };

  const handleOptionsKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      searchInputRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = Array.from(
        optionsContainerRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [],
      );
      if (buttons.length === 0) return;
      event.preventDefault();
      const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        currentIndex < 0 ? 0 : (currentIndex + delta + buttons.length) % buttons.length;
      buttons[nextIndex]?.focus();
    }
  };

  const previewResolvedOptions = useMemo(() => {
    if (!previewRow) return undefined;
    if (previewRow.isSelected) return modelSelection?.options;
    return sanitizeModelOptionsForTarget({
      sourceOptions: modelSelection?.options,
      targetDescriptors: previewOptionDescriptors,
      sameProvider: modelSelection?.instanceId === previewRow.providerId,
    });
  }, [modelSelection?.instanceId, modelSelection?.options, previewOptionDescriptors, previewRow]);

  const showProviderOnRows = isSearching || isFavoritesView;

  const renderModelRow = (row: PickerModelRow, visibleIndex: number) => {
    const isHighlighted = effectiveHighlightedRow?.key === row.key;
    const isDuplicateName = (duplicateNames.get(row.model.name) ?? 0) > 1;
    const disambiguationTag = isDuplicateName
      ? row.model.subProvider || row.providerLabel || row.model.slug
      : null;
    const meta = [
      row.display.localized ? row.display.original : null,
      showProviderOnRows && !isDuplicateName ? row.providerLabel : null,
      !isDuplicateName && row.model.subProvider ? row.model.subProvider : null,
      row.model.isDefault && !showProviderOnRows && !row.display.localized
        ? t("Provider default")
        : null,
    ].filter((part): part is string => Boolean(part));
    const slot = visibleIndex < QUICK_SELECT_SLOTS ? String(visibleIndex + 1) : null;

    return (
      <div
        key={row.key}
        id={optionId(visibleIndex)}
        role="option"
        aria-selected={row.isSelected}
        data-model-row={row.key}
        data-model-index={visibleIndex}
        data-highlighted={isHighlighted ? "true" : "false"}
        data-active={row.isSelected ? "true" : undefined}
        data-favorite={row.isFavorite ? "true" : undefined}
        className="mp-row"
        style={
          {
            "--mp-accent": getProviderAccentColor(row.provider, row.providerIconKey),
          } as CSSProperties
        }
      >
        {isHighlighted ? (
          <span aria-hidden="true" data-highlight-indicator="true" className="mp-row-indicator" />
        ) : null}
        <button
          type="button"
          tabIndex={-1}
          title={`${row.model.name} (${row.model.slug})${row.model.isDefault ? " · " + t("Provider default") : ""}`}
          onClick={() => {
            setHighlightedKey(row.key);
            commitModelSelection(row, { close: false });
          }}
          className="mp-row-main"
        >
          <span aria-hidden="true" className="mp-slot" data-empty={slot ? undefined : "true"}>
            {slot}
          </span>
          <span className="mp-row-icon">
            <ProviderIcon
              provider={resolveProviderIdentityKey(row.provider.driver, row.provider.instanceId)}
              providerName={row.provider.displayName}
              size={16}
              colored
            />
          </span>
          <span className="mp-row-text">
            <span className="mp-row-name">
              <span className="mp-row-label">{row.display.label}</span>
              {disambiguationTag ? <span className="mp-row-tag">{disambiguationTag}</span> : null}
              {row.model.badge === "new" ? <span className="mp-badge">{t("New")}</span> : null}
            </span>
            {meta.length > 0 ? <span className="mp-row-meta">{meta.join(" · ")}</span> : null}
          </span>
          {row.isSelected ? (
            <span className="mp-live">
              <Check className="mp-live-icon" aria-hidden="true" />
              <span>{t("Active")}</span>
            </span>
          ) : null}
        </button>

        <button
          type="button"
          tabIndex={-1}
          aria-label={
            row.isFavorite
              ? t("Unstar {model}", { model: row.model.name })
              : t("Star {model}", { model: row.model.name })
          }
          aria-pressed={row.isFavorite}
          data-favorites-view={isFavoritesView ? "true" : undefined}
          onClick={(event) => {
            event.stopPropagation();
            void toggleModelFavorite(row.providerId, row.model.slug, !row.isFavorite).catch(
              () => undefined,
            );
          }}
          className="mp-star"
        >
          <Star
            className="mp-star-icon"
            fill={row.isFavorite ? "currentColor" : "none"}
            aria-hidden="true"
          />
        </button>
      </div>
    );
  };

  const showLegacySection =
    !isSearching &&
    activeRailId !== FAVORITES_RAIL_ID &&
    !providerActionNotice?.replaceList &&
    providerSplitRows.legacy.length > 0;

  const previewHeaderLabel = previewRow
    ? previewRow.key !== activeRow?.key
      ? t("Configuring: {model}", { model: previewRow.display.shortLabel })
      : previewRow.display.shortLabel
    : t("Model options");

  const listTitle = isSearching
    ? t("Search results")
    : isFavoritesView
      ? t("Favorites")
      : (selectedRailEntry?.label ?? t("Available models"));

  const activeEffortLabel = activeRow
    ? formatModelEffortLabel(
        activeRow.provider,
        activeRow.model.slug,
        modelSelection?.options,
        cwd ?? undefined,
      )
    : null;

  const effortDescriptor = findEffortDescriptor(previewOptionDescriptors);
  const renderDescriptor = (descriptor: WireProviderOptionDescriptor) => {
    const currentValue = getOptionValue(previewResolvedOptions, descriptor.id);
    const descriptorLabel = localizeOptionLabel(descriptor.label, t);
    if (descriptor.type === "boolean") {
      const checked =
        typeof currentValue === "boolean" ? currentValue : Boolean(descriptor.currentValue);
      return (
        <div key={descriptor.id} className="mp-toggle">
          <span className="mp-toggle-label">{descriptorLabel}</span>
          <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={descriptorLabel}
            onClick={() => handlePreviewOptionChange(descriptor.id, !checked)}
            className="mp-switch"
          >
            <span aria-hidden="true" className="mp-switch-track" />
            <span className="mp-switch-text">{checked ? t("On") : t("Off")}</span>
          </button>
        </div>
      );
    }

    const { visibleChoices, defaultChoiceId, activeChoice } = selectChoices(
      descriptor,
      currentValue,
    );
    if (!activeChoice) return null;
    const activeChoiceId = activeChoice.id;
    const isLadder = descriptor === effortDescriptor;

    return (
      <div key={descriptor.id} role="group" aria-label={descriptorLabel} className="mp-field">
        <p className="mp-eyebrow">{descriptorLabel}</p>
        <div
          className="mp-choices"
          data-ladder={isLadder ? "true" : undefined}
          data-count={visibleChoices.length}
        >
          {visibleChoices.map((choice, index) => {
            const selected = activeChoiceId === choice.id;
            const description = choice.description
              ? localizeOptionLabel(choice.description, t)
              : undefined;
            return (
              <button
                key={choice.id}
                type="button"
                aria-pressed={selected}
                title={description}
                data-default={choice.id === defaultChoiceId ? "true" : undefined}
                onClick={() => handlePreviewOptionChange(descriptor.id, choice.id)}
                className="mp-choice"
                style={
                  isLadder
                    ? ({
                        "--mp-step": index + 1,
                        "--mp-steps": visibleChoices.length,
                      } as CSSProperties)
                    : undefined
                }
              >
                {localizeOptionLabel(choice.label, t)}
              </button>
            );
          })}
        </div>
        {activeChoice?.description ? (
          <p className="mp-field-note">{localizeOptionLabel(activeChoice.description, t)}</p>
        ) : null}
      </div>
    );
  };

  const effectiveDestination: PaneDestination | null =
    destination ??
    (draftSplitSlot ? { slot: draftSplitSlot, project: tNav("New thread"), title: "" } : null);
  const destinationSlot = effectiveDestination?.slot;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t("Model and execution settings")}
      popover={supportsPopover() ? "manual" : undefined}
      data-model-picker-popover="true"
      data-pane-number={destinationSlot}
      data-align={align}
      className="mp-panel"
    >
      <span aria-hidden="true" className="mp-tether" />
      <div className="mp-frame">
        {effectiveDestination ? (
          <div
            className="mp-dest"
            data-model-picker-destination="true"
            data-pane-number={destinationSlot}
          >
            {destinationSlot ? (
              <span className="mp-dest-slot" data-open-pane={destinationSlot}>
                <b>0{destinationSlot}</b>
                <span aria-hidden="true" data-pane-cuts={destinationSlot} className="mp-dest-cuts">
                  {[1, 2, 3].map((cut) => (
                    <span key={cut} data-lit={cut <= destinationSlot ? "true" : undefined} />
                  ))}
                </span>
              </span>
            ) : null}
            <span className="mp-dest-project" title={effectiveDestination.project}>
              {effectiveDestination.project}
            </span>
            {effectiveDestination.title ? (
              <>
                <span aria-hidden="true" className="mp-dest-sep">
                  /
                </span>
                <span className="mp-dest-title" title={effectiveDestination.title}>
                  {effectiveDestination.title}
                </span>
              </>
            ) : null}
            {effectiveDestination.branch ? (
              <span className="mp-dest-branch" title={effectiveDestination.branch}>
                {effectiveDestination.branch}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="mp-body">
          <div className="mp-spine">
            <div className="mp-search">
              <Search className="mp-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-expanded={true}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={
                  effectiveHighlightedRow
                    ? optionId(
                        Math.max(
                          0,
                          visibleRows.findIndex((row) => row.key === effectiveHighlightedRow.key),
                        ),
                      )
                    : undefined
                }
                value={searchQuery}
                onChange={(event) => {
                  setSearchQuery(event.target.value);
                  setHighlightedKey(null);
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder={t("Search models...")}
                aria-label={t("Search models")}
                spellCheck={false}
                autoComplete="off"
                className="mp-search-input"
              />
              {searchQuery.length > 0 ? (
                <button
                  type="button"
                  aria-label={t("Clear search")}
                  onClick={() => {
                    setSearchQuery("");
                    setHighlightedKey(null);
                    searchInputRef.current?.focus();
                  }}
                  className="mp-search-clear"
                >
                  <X className="mp-search-clear-icon" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <p className="mp-eyebrow mp-spine-label">{t("Model providers")}</p>
            <div
              role="tablist"
              aria-label={t("Model providers")}
              aria-orientation="vertical"
              onKeyDown={handleRailKeyDown}
              className="mp-filters"
            >
              <button
                ref={(node) => {
                  if (node) {
                    railButtonsRef.current.set(FAVORITES_RAIL_ID, node);
                  } else {
                    railButtonsRef.current.delete(FAVORITES_RAIL_ID);
                  }
                }}
                type="button"
                role="tab"
                aria-selected={isFavoritesView}
                aria-label={t("Favorites")}
                title={
                  pickableFavoriteRows.length > 0
                    ? t("Favorites ({count})", { count: pickableFavoriteRows.length })
                    : t("Favorites")
                }
                tabIndex={activeRailId === FAVORITES_RAIL_ID ? 0 : -1}
                data-rail-favorites="true"
                onClick={() => selectRailTab(FAVORITES_RAIL_ID)}
                className="mp-filter"
              >
                <Star
                  className="mp-filter-star"
                  fill={isFavoritesView ? "currentColor" : "none"}
                  aria-hidden="true"
                />
                <span className="mp-filter-label">{t("Favorites")}</span>
                <span className="mp-filter-count">{pickableFavoriteRows.length}</span>
              </button>

              {railEntries.map((entry) => {
                const isActive = !isSearching && activeRailId === entry.id;
                const count = allProviderRowsByInstance.get(entry.id)?.length ?? 0;
                return (
                  <button
                    key={entry.id}
                    ref={(node) => {
                      if (node) {
                        railButtonsRef.current.set(entry.id, node);
                      } else {
                        railButtonsRef.current.delete(entry.id);
                      }
                    }}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-label={entry.label}
                    title={entry.title}
                    tabIndex={activeRailId === entry.id ? 0 : -1}
                    data-rail-provider={entry.canonicalKey}
                    data-health={entry.health}
                    onClick={() => selectRailTab(entry.id)}
                    className="mp-filter"
                    style={{ "--mp-accent": entry.accentColor } as CSSProperties}
                  >
                    <ProviderIcon
                      provider={resolveProviderIdentityKey(
                        entry.provider.driver,
                        entry.provider.instanceId,
                      )}
                      providerName={entry.provider.displayName}
                      size={16}
                      colored
                    />
                    <span className="mp-filter-label">{entry.label}</span>
                    <span className="mp-filter-count">{count}</span>
                    <span aria-hidden="true" className="mp-led" />
                  </button>
                );
              })}
            </div>

            {onChangeInteractionMode ? (
              <div className="mp-mode">
                <p className="mp-eyebrow">{t("Interaction mode")}</p>
                <div role="group" aria-label={t("Interaction mode")} className="mp-segment">
                  {INTERACTION_MODE_OPTIONS.map((option) => {
                    const selected = interactionMode === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={selected}
                        data-mode={option.id}
                        onClick={() => onChangeInteractionMode(option.id)}
                        className="mp-segment-button"
                      >
                        {localizeOptionLabel(option.label, t)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>

          <div className="mp-list-column">
            <div className="mp-list-head">
              <span className="mp-list-title">{listTitle}</span>
              <span className="mp-list-count">
                {t(visibleRows.length === 1 ? "{count} model" : "{count} models", {
                  count: visibleRows.length,
                })}
              </span>
            </div>
            <div
              ref={listContainerRef}
              id={listboxId}
              role="listbox"
              aria-label={t("Available models")}
              className="mp-list"
            >
              {providerActionNotice?.replaceList ? (
                <div className="mp-empty">
                  <p className="mp-empty-title">{providerActionNotice.title}</p>
                  <p className="mp-empty-detail">{providerActionNotice.detail}</p>
                  <button type="button" onClick={handleOpenProviderSettings} className="mp-action">
                    {t("Open Provider Settings")}
                  </button>
                </div>
              ) : isFavoritesView && visibleRows.length === 0 ? (
                <div className="mp-empty">
                  <Star className="mp-empty-icon" aria-hidden="true" />
                  <p className="mp-empty-title">{t("No favorite models yet")}</p>
                  <p className="mp-empty-detail">
                    {t("Star any model from a provider tab to pin it here.")}
                  </p>
                </div>
              ) : visibleRows.length === 0 ? (
                <div className="mp-empty">
                  <p className="mp-empty-title">{t("No matching models")}</p>
                  <p className="mp-empty-detail">
                    {t("Try another search term or pick a provider on the left.")}
                  </p>
                </div>
              ) : (
                <>
                  {providerActionNotice && !providerActionNotice.replaceList ? (
                    <div className="mp-notice">
                      <div className="mp-notice-text">
                        <p className="mp-notice-title">{providerActionNotice.title}</p>
                        <p className="mp-notice-detail">{providerActionNotice.detail}</p>
                      </div>
                      <button
                        type="button"
                        onClick={handleOpenProviderSettings}
                        className="mp-action"
                      >
                        {t("Open Provider Settings")}
                      </button>
                    </div>
                  ) : null}

                  {showLegacySection ? (
                    <>
                      {providerSplitRows.primary.map((row, idx) => renderModelRow(row, idx))}
                      <button
                        type="button"
                        aria-expanded={legacyExpanded}
                        onClick={() => setLegacyExpandedOverride(!legacyExpanded)}
                        className="mp-legacy"
                      >
                        <ChevronRight className="mp-legacy-icon" aria-hidden="true" />
                        <span>
                          {t("Older models ({count})", { count: providerSplitRows.legacy.length })}
                        </span>
                      </button>
                      {legacyExpanded
                        ? providerSplitRows.legacy.map((row, offset) =>
                            renderModelRow(row, providerSplitRows.primary.length + offset),
                          )
                        : null}
                    </>
                  ) : (
                    visibleRows.map((row, idx) => renderModelRow(row, idx))
                  )}
                </>
              )}
            </div>
            {effectiveHighlightedRow &&
            effortDescriptor &&
            visibleRows.length <= 4 &&
            !providerActionNotice ? (
              <EffortDial
                row={effectiveHighlightedRow}
                descriptor={effortDescriptor}
                options={previewResolvedOptions}
              />
            ) : null}
          </div>

          <section
            ref={optionsContainerRef}
            onKeyDown={handleOptionsKeyDown}
            aria-label={t("Model options")}
            data-preview={previewRow && !previewRow.isSelected ? "true" : undefined}
            className="mp-deck"
          >
            <div className="mp-deck-head">
              {previewRow ? (
                <span className="mp-deck-icon">
                  <ProviderIcon
                    provider={resolveProviderIdentityKey(
                      previewRow.provider.driver,
                      previewRow.provider.instanceId,
                    )}
                    providerName={previewRow.provider.displayName}
                    size={16}
                    colored
                  />
                </span>
              ) : null}
              <span data-options-header="true" className="mp-deck-title">
                {previewHeaderLabel}
              </span>
            </div>

            <div className="mp-deck-body">
              {previewRow && (previewOptionDescriptors.length > 0 || previewSupportsUltrathink) ? (
                <>
                  {previewOptionDescriptors.map(renderDescriptor)}
                  {previewSupportsUltrathink ? (
                    <div className="mp-toggle" data-ultrathink="true">
                      <span className="mp-toggle-label">
                        <Sparkles className="mp-ultra-icon" aria-hidden="true" />
                        <span>Ultrathink</span>
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={previewUltrathinkActive}
                        aria-label="Ultrathink"
                        onClick={handlePreviewUltrathinkToggle}
                        className="mp-switch"
                      >
                        <span aria-hidden="true" className="mp-switch-track" />
                        <span className="mp-switch-text">
                          {previewUltrathinkActive ? t("On") : t("Off")}
                        </span>
                      </button>
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="mp-deck-empty">{t("No configurable options for this model.")}</p>
              )}
            </div>

            {quotaWindows.length > 0 ? (
              <div className="mp-telemetry">
                <p className="mp-eyebrow">{t("Usage limits")}</p>
                <QuotaMicroBars windows={quotaWindows} layout="stacked" />
              </div>
            ) : null}
          </section>
        </div>

        <div className="mp-foot">
          <span data-shortcut-legend="true" className="mp-legend">
            <kbd className="cockpit-kbd">↑↓</kbd>
            <span aria-hidden="true">·</span>
            <kbd className="cockpit-kbd">↵</kbd>
            <span aria-hidden="true">·</span>
            <kbd className="cockpit-kbd">Ctrl+1–9</kbd>
          </span>
          {activeRow ? (
            <span className="mp-armed" data-armed="true">
              <span aria-hidden="true" className="mp-armed-led" />
              <span className="mp-armed-name">{activeRow.display.shortLabel}</span>
              {activeEffortLabel ? (
                <span className="mp-armed-effort">{localizeOptionLabel(activeEffortLabel, t)}</span>
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
