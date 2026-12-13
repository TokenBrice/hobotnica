import type {
  WireModelSelection,
  WireProviderInteractionMode,
  WireProviderOptionDescriptor,
  WireProviderOptionSelection,
  WireProviderStatus,
  WireServerProviderModel,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, Search, Sparkles, Star, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useT, type Translator } from "../i18n/index.ts";
import { getAvailableModelsForProvider } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  applyUltrathinkOption,
  CANONICAL_PROVIDER_META,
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
import { useViewportClampX, useViewportFlipY } from "../state/useViewportClampX.ts";
import { ProviderIcon, resolveProviderIconKey } from "./ProviderIcons.tsx";
import { QuotaMicroBars } from "./QuotaMicroBars.tsx";

const FAVORITES_RAIL_ID = "__favorites__";
const VIEWPORT_GUTTER_PX = 12;
const CANONICAL_RAIL_ORDER: ReadonlyArray<CanonicalProviderKey> = [
  "codex",
  "claude",
  "gemini",
  "glm",
  "grok",
  "deepseek",
];

const KNOWN_OPTION_DESCRIPTOR_LABELS: ReadonlySet<string> = new Set([
  "Reasoning",
  "Service Tier",
  "Fast Mode",
]);

const KNOWN_OPTION_CHOICE_LABELS: ReadonlySet<string> = new Set([
  "Minimal",
  "Low",
  "Medium",
  "High",
  "Extra High",
  "Max",
  "Standard",
  "Fast",
  "Flex",
  "Default",
  "Auto",
  "Off",
  "On",
]);

const KNOWN_OPTION_CHOICE_DESCRIPTIONS: ReadonlySet<string> = new Set([
  "xhigh effort plus multi-agent workflow orchestration",
]);

function translateKnownLabel(label: string, known: ReadonlySet<string>, t: Translator): string {
  return known.has(label) ? t(label) : label;
}

export interface ModelPickerPopoverProps {
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly modelSelection: WireModelSelection | null;
  readonly interactionMode: WireProviderInteractionMode;
  readonly cwd?: string | null | undefined;
  readonly align: "left" | "right";
  readonly placement: "top" | "bottom";
  readonly ultrathinkEnabled?: boolean | undefined;
  readonly onToggleUltrathink?: (() => void) | undefined;
  readonly onSelectModel: (next: WireModelSelection) => void;
  readonly onChangeInteractionMode?: ((mode: WireProviderInteractionMode) => void) | undefined;
  readonly onClose: (options?: { readonly restoreFocus?: boolean }) => void;
}

interface RailEntry {
  readonly id: string;
  readonly canonicalKey: CanonicalProviderKey | "custom";
  readonly label: string;
  readonly provider: WireProviderStatus;
  readonly accentColor: string;
  readonly statusDotColor: string | null;
  readonly dimmed: boolean;
  readonly title: string;
}

interface PickerModelRow {
  readonly key: string;
  readonly provider: WireProviderStatus;
  readonly providerId: string;
  readonly providerIconKey: CanonicalProviderKey | "custom";
  readonly providerLabel: string;
  readonly model: WireServerProviderModel;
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
): {
  readonly statusDotColor: string | null;
  readonly dimmed: boolean;
  readonly title: string;
} {
  if (!provider.enabled || provider.status === "disabled") {
    return {
      statusDotColor: "var(--ink-muted)",
      dimmed: true,
      title: t("{label}: Disabled", { label }),
    };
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
    return {
      statusDotColor: "var(--status-failed)",
      dimmed: false,
      title: `${label}: ${detail}`,
    };
  }
  if (provider.auth.status === "unauthenticated" || provider.status === "warning") {
    const detail =
      provider.message ??
      (provider.auth.status === "unauthenticated" ? t("Authentication required") : t("Warning"));
    return {
      statusDotColor: "var(--status-needs-you)",
      dimmed: false,
      title: `${label}: ${detail}`,
    };
  }
  return {
    statusDotColor: null,
    dimmed: false,
    title: label,
  };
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
    row.model.name,
    row.model.shortName ?? "",
    row.model.slug,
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
  ultrathinkEnabled,
  onToggleUltrathink,
  onSelectModel,
  onChangeInteractionMode,
  onClose,
}: ModelPickerPopoverProps) {
  const t = useT("composer");
  const favorites = useCockpitStore((state) => state.settings?.favorites ?? null);
  const toggleModelFavorite = useCockpitStore((state) => state.toggleModelFavorite);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const railButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const optionsContainerRef = useRef<HTMLDivElement | null>(null);

  const anchorKey = `${align}:${placement}`;
  const shiftX = useViewportClampX(true, popoverRef, VIEWPORT_GUTTER_PX, anchorKey);
  const verticalFit = useViewportFlipY(popoverRef, placement, VIEWPORT_GUTTER_PX);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [legacyExpandedOverride, setLegacyExpandedOverride] = useState<boolean | null>(null);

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

    const entries: RailEntry[] = [];
    for (const key of CANONICAL_RAIL_ORDER) {
      for (const provider of groupedByCanonical.get(key) ?? []) {
        const label = getProviderLabel(provider, key);
        const health = getProviderRailHealth(provider, label, t);
        entries.push({
          id: provider.instanceId,
          canonicalKey: key,
          label,
          provider,
          accentColor: getProviderAccentColor(provider, key),
          statusDotColor: health.statusDotColor,
          dimmed: health.dimmed,
          title: health.title,
        });
      }
    }

    for (const provider of customProviders) {
      const label = getProviderLabel(provider, "custom");
      const health = getProviderRailHealth(provider, label, t);
      entries.push({
        id: provider.instanceId,
        canonicalKey: "custom",
        label,
        provider,
        accentColor: getProviderAccentColor(provider, "custom"),
        statusDotColor: health.statusDotColor,
        dimmed: health.dimmed,
        title: health.title,
      });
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
  }, [cwd, favoriteKeySet, modelSelection?.instanceId, modelSelection?.model, railEntries]);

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
    const handleQuickSelect = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      const digitMatch = /^Digit([1-9])$/u.exec(event.code);
      if (!digitMatch) return;
      const index = Number(digitMatch[1]) - 1;
      const targetRow = visibleRows[index];
      if (!targetRow) return;
      event.preventDefault();
      event.stopPropagation();
      commitModelSelection(targetRow, { close: true });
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
      commitModelSelection(effectiveHighlightedRow, { close: true });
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

  const handleOptionsKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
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

  const renderModelRow = (row: PickerModelRow, visibleIndex: number) => {
    const isHighlighted = effectiveHighlightedRow?.key === row.key;
    const isDuplicateName = (duplicateNames.get(row.model.name) ?? 0) > 1;
    const disambiguationTag = isDuplicateName
      ? row.model.subProvider || row.providerLabel || row.model.slug
      : null;

    return (
      <div
        key={row.key}
        role="option"
        aria-selected={row.isSelected}
        data-model-row={row.key}
        data-model-index={visibleIndex}
        data-highlighted={isHighlighted ? "true" : "false"}
        className={`group relative flex h-8 items-center gap-1.5 rounded-[var(--radius-card)] px-2 transition-colors ${
          isHighlighted
            ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
            : row.isSelected
              ? "text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
              : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        {isHighlighted ? (
          <span
            aria-hidden="true"
            data-highlight-indicator="true"
            className="pointer-events-none absolute inset-y-1 left-0 w-0.5 rounded-full bg-[var(--accent-primary)]"
          />
        ) : null}
        <button
          type="button"
          tabIndex={-1}
          title={`${row.model.name} (${row.model.slug})`}
          onClick={() => commitModelSelection(row, { close: true })}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-ui font-normal focus:outline-none"
        >
          <ProviderIcon
            provider={resolveProviderIdentityKey(row.provider.driver, row.provider.instanceId)}
            providerName={row.provider.displayName}
            size={15}
            colored
          />
          <span className="min-w-0 truncate">{row.model.name}</span>
          {disambiguationTag ? (
            <span className="shrink-0 text-2xs text-[var(--ink-muted)]">{disambiguationTag}</span>
          ) : null}
          {row.model.badge === "new" ? (
            <span className="shrink-0 rounded-full bg-[var(--status-success-surface)] px-1.5 py-px text-2xs font-semibold tracking-wide text-[var(--status-success)] uppercase">
              {t("New")}
            </span>
          ) : null}
          {row.isSelected ? (
            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" aria-hidden="true" />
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
          onClick={(event) => {
            event.stopPropagation();
            void toggleModelFavorite(row.providerId, row.model.slug, !row.isFavorite).catch(
              () => undefined,
            );
          }}
          className={`shrink-0 cursor-pointer rounded-[var(--radius-control)] p-0.5 transition-opacity ${
            isFavoritesView
              ? "text-[var(--status-needs-you)] opacity-65 group-hover:opacity-100 focus:opacity-100"
              : row.isFavorite
                ? "text-[var(--status-needs-you)] opacity-90 hover:opacity-100"
                : "text-[var(--ink-muted)] opacity-0 group-hover:opacity-100 hover:text-[var(--status-needs-you)] focus:opacity-100"
          }`}
        >
          <Star
            className="h-3.5 w-3.5"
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
      ? t("Configuring: {model}", { model: previewRow.model.shortName || previewRow.model.name })
      : previewRow.model.shortName || previewRow.model.name
    : t("Model options");

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t("Model and execution settings")}
      style={{
        ...(shiftX !== 0 ? { transform: `translateX(${shiftX}px)` } : {}),
        ...(verticalFit.maxHeightPx !== null ? { maxHeight: `${verticalFit.maxHeightPx}px` } : {}),
      }}
      className={`absolute z-[var(--z-popover)] flex w-[560px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-popover)] ${
        verticalFit.placement === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5"
      } ${align === "right" ? "right-0" : "left-0"}`}
    >
      <div className="flex h-[356px] min-h-0 max-sm:h-auto max-sm:max-h-[70vh] max-sm:flex-col">
        {/* Pane 1 — Left Provider Icon Rail */}
        <div
          role="tablist"
          aria-label={t("Model providers")}
          aria-orientation="vertical"
          onKeyDown={handleRailKeyDown}
          className="flex w-11 shrink-0 flex-col items-center gap-1 overflow-x-hidden overflow-y-auto [scrollbar-width:none] rounded-tl-[var(--radius-shell)] border-r border-[var(--hairline-subtle)] bg-[var(--surface-rail)] py-2 max-sm:w-full max-sm:flex-row max-sm:overflow-x-auto max-sm:overflow-y-hidden max-sm:rounded-t-[var(--radius-shell)] max-sm:border-r-0 max-sm:border-b max-sm:px-2"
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
            aria-selected={!isSearching && activeRailId === FAVORITES_RAIL_ID}
            aria-label={t("Favorites")}
            title={
              pickableFavoriteRows.length > 0
                ? t("Favorites ({count})", { count: pickableFavoriteRows.length })
                : t("Favorites")
            }
            onClick={() => selectRailTab(FAVORITES_RAIL_ID)}
            className={`relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] transition-colors hover:bg-[var(--surface-hover)] ${
              !isSearching && activeRailId === FAVORITES_RAIL_ID
                ? "text-[var(--status-needs-you)]"
                : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            }`}
          >
            <Star
              className="h-[18px] w-[18px]"
              fill={!isSearching && activeRailId === FAVORITES_RAIL_ID ? "currentColor" : "none"}
              aria-hidden="true"
            />
            {!isSearching && activeRailId === FAVORITES_RAIL_ID ? (
              <span
                aria-hidden="true"
                className="absolute top-1/2 right-0.5 h-4 w-[2.5px] -translate-y-1/2 rounded-full max-sm:top-auto max-sm:right-auto max-sm:bottom-0.5 max-sm:left-1/2 max-sm:h-[2.5px] max-sm:w-4 max-sm:-translate-x-1/2 max-sm:translate-y-0"
                style={{ backgroundColor: "var(--status-needs-you)" }}
              />
            ) : null}
          </button>

          <div
            aria-hidden="true"
            className="my-0.5 h-px w-5 shrink-0 bg-[var(--hairline-subtle)] max-sm:mx-0.5 max-sm:my-0 max-sm:h-5 max-sm:w-px"
          />

          {railEntries.map((entry) => {
            const isActive = !isSearching && activeRailId === entry.id;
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
                data-rail-provider={entry.canonicalKey}
                onClick={() => selectRailTab(entry.id)}
                className={`relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] transition-colors hover:bg-[var(--surface-hover)] ${
                  isActive
                    ? "text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                } ${entry.dimmed ? "opacity-60" : ""}`}
              >
                <ProviderIcon
                  provider={resolveProviderIdentityKey(
                    entry.provider.driver,
                    entry.provider.instanceId,
                  )}
                  providerName={entry.provider.displayName}
                  size={18}
                  colored
                />
                {entry.statusDotColor ? (
                  <span
                    aria-hidden="true"
                    className="absolute right-1 bottom-1 h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: entry.statusDotColor }}
                  />
                ) : null}
                {isActive ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1/2 right-0.5 h-4 w-[2.5px] -translate-y-1/2 rounded-full max-sm:top-auto max-sm:right-auto max-sm:bottom-0.5 max-sm:left-1/2 max-sm:h-[2.5px] max-sm:w-4 max-sm:-translate-x-1/2 max-sm:translate-y-0"
                    style={{ backgroundColor: entry.accentColor }}
                  />
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Pane 2 — Center Searchable Model List */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-popover)]">
          <div className="shrink-0 px-3 pt-2 pb-1.5">
            <div className="flex h-7 items-center gap-2 border-b border-[var(--hairline-subtle)] pb-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(event) => {
                  setSearchQuery(event.target.value);
                  setHighlightedKey(null);
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder={t("Search models...")}
                aria-label={t("Search models")}
                className="min-w-0 flex-1 bg-transparent text-ui text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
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
                  className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>

          <div
            ref={listContainerRef}
            role="listbox"
            aria-label={t("Available models")}
            className="min-h-0 flex-1 space-y-0.5 overflow-x-hidden overflow-y-auto px-1.5 pb-1.5"
          >
            {providerActionNotice?.replaceList ? (
              <div className="flex h-full flex-col items-center justify-center gap-2.5 px-4 text-center">
                <div className="space-y-1">
                  <p className="text-xs font-medium text-[var(--ink-primary)]">
                    {providerActionNotice.title}
                  </p>
                  <p className="text-2xs leading-relaxed text-[var(--ink-muted)]">
                    {providerActionNotice.detail}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleOpenProviderSettings}
                  className="cursor-pointer rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                >
                  {t("Open Provider Settings")}
                </button>
              </div>
            ) : !isSearching && activeRailId === FAVORITES_RAIL_ID && visibleRows.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
                <Star className="h-5 w-5 text-[var(--ink-muted)]" aria-hidden="true" />
                <p className="text-xs font-medium text-[var(--ink-primary)]">
                  {t("No favorite models yet")}
                </p>
                <p className="text-2xs text-[var(--ink-muted)]">
                  {t("Star any model from a provider tab to pin it here.")}
                </p>
              </div>
            ) : visibleRows.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center">
                <p className="text-xs font-medium text-[var(--ink-secondary)]">
                  {t("No matching models")}
                </p>
                <p className="text-2xs text-[var(--ink-muted)]">
                  {t("Try another search term or pick a provider on the left.")}
                </p>
              </div>
            ) : (
              <>
                {providerActionNotice && !providerActionNotice.replaceList ? (
                  <div className="mb-1.5 flex items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--status-needs-you)]/35 bg-[var(--status-needs-you-surface)] px-2.5 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-2xs font-medium text-[var(--ink-primary)]">
                        {providerActionNotice.title}
                      </p>
                      <p className="truncate text-2xs text-[var(--ink-muted)]">
                        {providerActionNotice.detail}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleOpenProviderSettings}
                      className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-1 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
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
                      className="mt-1 flex w-full cursor-pointer items-center gap-1 rounded-[var(--radius-card)] px-2 py-1 text-left text-2xs font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                    >
                      <span>
                        {t("Older models ({count})", { count: providerSplitRows.legacy.length })}{" "}
                        {legacyExpanded ? "▾" : "▸"}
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
        </div>

        {/* Pane 3 — Right Contextual Options Column */}
        <div
          ref={optionsContainerRef}
          onKeyDown={handleOptionsKeyDown}
          aria-label={t("Model options")}
          className="flex w-[198px] shrink-0 flex-col rounded-tr-[var(--radius-shell)] border-l border-[var(--hairline-subtle)] bg-[var(--surface-popover)] max-sm:max-h-[45%] max-sm:min-h-0 max-sm:w-full max-sm:shrink max-sm:rounded-none max-sm:border-t max-sm:border-l-0"
        >
          <div className="shrink-0 px-3 pt-2 pb-1.5">
            <div className="flex h-7 items-center border-b border-[var(--hairline-subtle)] pb-1.5">
              <span
                data-options-header="true"
                className="truncate text-xs font-medium text-[var(--ink-secondary)]"
              >
                {previewHeaderLabel}
              </span>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-2 pb-2">
            {previewRow && (previewOptionDescriptors.length > 0 || previewSupportsUltrathink) ? (
              <>
                {previewOptionDescriptors.map((descriptor) => {
                  const currentValue = getOptionValue(previewResolvedOptions, descriptor.id);
                  const descriptorLabel = translateKnownLabel(
                    descriptor.label,
                    KNOWN_OPTION_DESCRIPTOR_LABELS,
                    t,
                  );
                  if (descriptor.type === "boolean") {
                    const checked =
                      typeof currentValue === "boolean"
                        ? currentValue
                        : Boolean(descriptor.currentValue);
                    return (
                      <div
                        key={descriptor.id}
                        className="flex h-7 items-center justify-between gap-2 rounded-[var(--radius-control)] px-2"
                      >
                        <span className="truncate text-ui text-[var(--ink-secondary)]">
                          {descriptorLabel}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={checked}
                          aria-label={descriptorLabel}
                          onClick={() => handlePreviewOptionChange(descriptor.id, !checked)}
                          className={`shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-2xs font-medium transition-colors ${
                            checked
                              ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                              : "bg-[var(--surface-subtle)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                          }`}
                        >
                          {checked ? t("On") : t("Off")}
                        </button>
                      </div>
                    );
                  }

                  const visibleChoices = getVisibleSelectChoices(descriptor);
                  if (visibleChoices.length === 0) return null;
                  const defaultChoiceId =
                    visibleChoices.find((choice) => choice.isDefault)?.id ??
                    (descriptor.currentValue &&
                    visibleChoices.some((choice) => choice.id === descriptor.currentValue)
                      ? descriptor.currentValue
                      : visibleChoices[0]?.id) ??
                    "";
                  const activeChoiceId =
                    typeof currentValue === "string" &&
                    visibleChoices.some((choice) => choice.id === currentValue)
                      ? currentValue
                      : defaultChoiceId;

                  return (
                    <div key={descriptor.id} className="space-y-1">
                      <p className="px-2 text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                        {descriptorLabel}
                      </p>
                      <div className="space-y-0.5">
                        {visibleChoices.map((choice) => {
                          const selected = activeChoiceId === choice.id;
                          return (
                            <button
                              key={choice.id}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => handlePreviewOptionChange(descriptor.id, choice.id)}
                              className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control)] px-2 text-left text-ui transition-colors ${
                                choice.description ? "py-1.5" : "h-7"
                              } ${
                                selected
                                  ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
                                  : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                              }`}
                            >
                              <span className="min-w-0">
                                <span className="block truncate">
                                  {translateKnownLabel(choice.label, KNOWN_OPTION_CHOICE_LABELS, t)}
                                </span>
                                {choice.description ? (
                                  <span className="block truncate text-2xs font-normal text-[var(--ink-muted)]">
                                    {translateKnownLabel(
                                      choice.description,
                                      KNOWN_OPTION_CHOICE_DESCRIPTIONS,
                                      t,
                                    )}
                                  </span>
                                ) : null}
                              </span>
                              {selected ? (
                                <Check
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]"
                                  aria-hidden="true"
                                />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}

                {previewSupportsUltrathink ? (
                  <div className="border-t border-[var(--hairline-subtle)] pt-2">
                    <div className="flex h-7 items-center justify-between gap-2 rounded-[var(--radius-control)] px-2">
                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-ui text-[var(--ink-secondary)]">
                        <Sparkles
                          className="h-3 w-3 shrink-0 text-[var(--provider-claude)]"
                          aria-hidden="true"
                        />
                        <span className="truncate">Ultrathink</span>
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={previewUltrathinkActive}
                        aria-label="Ultrathink"
                        onClick={handlePreviewUltrathinkToggle}
                        className={`shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-2xs font-medium transition-colors ${
                          previewUltrathinkActive
                            ? "bg-[var(--provider-claude)]/20 text-[var(--provider-claude)]"
                            : "bg-[var(--surface-subtle)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                        }`}
                      >
                        {previewUltrathinkActive ? t("On") : t("Off")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="px-2 py-2 text-2xs text-[var(--ink-muted)]">
                {t("No configurable options for this model.")}
              </p>
            )}
          </div>

          {quotaWindows.length > 0 ? (
            <div className="shrink-0 border-t border-[var(--hairline-subtle)] px-3 py-2">
              <QuotaMicroBars windows={quotaWindows} layout="stacked" />
            </div>
          ) : null}
        </div>
      </div>

      {/* Bottom Footer */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 rounded-b-[var(--radius-shell)] border-t border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-2.5">
        <span
          data-shortcut-legend="true"
          className="hidden items-center gap-1.5 text-2xs text-[var(--ink-muted)] sm:flex"
        >
          <kbd className="cockpit-kbd">↑↓</kbd>
          <span aria-hidden="true">·</span>
          <kbd className="cockpit-kbd">↵</kbd>
          <span aria-hidden="true">·</span>
          <kbd className="cockpit-kbd">Ctrl+1–9</kbd>
        </span>

        {onChangeInteractionMode ? (
          <div
            role="group"
            aria-label={t("Interaction mode")}
            className="ml-auto inline-flex items-center rounded-[var(--radius-card)] bg-[var(--surface-subtle)] p-0.5"
          >
            {INTERACTION_MODE_OPTIONS.map((option) => {
              const selected = interactionMode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onChangeInteractionMode(option.id)}
                  className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-0.5 text-xs transition-colors ${
                    selected
                      ? "bg-[var(--surface-elevated)] font-medium text-[var(--ink-primary)]"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {t(option.label)}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
