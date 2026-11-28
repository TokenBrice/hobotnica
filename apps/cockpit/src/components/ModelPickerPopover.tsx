import type {
  WireModelSelection,
  WireProviderInteractionMode,
  WireProviderOptionDescriptor,
  WireProviderOptionSelection,
  WireProviderStatus,
  WireRuntimeMode,
  WireServerProviderModel,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, ChevronUp, Search, Shield, Sparkles, Star, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
} from "react";

import { getAvailableModelsForProvider } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  applyUltrathinkOption,
  CANONICAL_PROVIDER_META,
  getOptionValue,
  INTERACTION_MODE_OPTIONS,
  isUltrathinkActive,
  resolveModelOptionDescriptors,
  RUNTIME_MODE_OPTIONS,
  selectProviderQuotaWindows,
  setOptionValue,
  type CanonicalProviderKey,
} from "../state/providerOptions.ts";
import { GlmIcon, ProviderIcon, resolveProviderIconKey } from "./ProviderIcons.tsx";
import { QuotaMicroBars } from "./QuotaMicroBars.tsx";

const FAVORITES_RAIL_ID = "__favorites__";
const UNCONFIGURED_GLM_RAIL_ID = "__unconfigured_glm__";
const VIEWPORT_GUTTER_PX = 12;

function parseTranslateX(transform: string): number {
  const match = /translateX\((-?\d+(?:\.\d+)?)px\)/u.exec(transform);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : 0;
}
const CANONICAL_RAIL_ORDER: ReadonlyArray<CanonicalProviderKey> = [
  "codex",
  "claude",
  "gemini",
  "glm",
];

export interface ModelPickerPopoverProps {
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly modelSelection: WireModelSelection | null;
  readonly interactionMode: WireProviderInteractionMode;
  readonly runtimeMode: WireRuntimeMode;
  readonly cwd?: string | null | undefined;
  readonly align: "left" | "right";
  readonly placement: "top" | "bottom";
  readonly escapeInterceptRef: MutableRefObject<(() => boolean) | null>;
  readonly ultrathinkEnabled?: boolean | undefined;
  readonly onToggleUltrathink?: (() => void) | undefined;
  readonly onSelectModel: (next: WireModelSelection) => void;
  readonly onChangeInteractionMode?: ((mode: WireProviderInteractionMode) => void) | undefined;
  readonly onChangeRuntimeMode?: ((mode: WireRuntimeMode) => void) | undefined;
  readonly onClose: (options?: { readonly restoreFocus?: boolean }) => void;
}

interface RailEntry {
  readonly id: string;
  readonly kind: "provider" | "unconfigured-glm";
  readonly canonicalKey: CanonicalProviderKey | "custom";
  readonly label: string;
  readonly provider: WireProviderStatus | null;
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
  const fromInstance = resolveProviderIconKey(provider.instanceId, provider.displayName);
  if (fromInstance !== "custom") return fromInstance;
  return resolveProviderIconKey(provider.driver, provider.displayName);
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
): {
  readonly statusDotColor: string | null;
  readonly dimmed: boolean;
  readonly title: string;
} {
  if (!provider.enabled || provider.status === "disabled") {
    return {
      statusDotColor: "var(--ink-muted)",
      dimmed: true,
      title: `${label}: Disabled`,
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
      (!provider.installed ? "CLI not installed" : "Unavailable");
    return {
      statusDotColor: "var(--status-failed)",
      dimmed: false,
      title: `${label}: ${detail}`,
    };
  }
  if (provider.auth.status === "unauthenticated" || provider.status === "warning") {
    const detail =
      provider.message ??
      (provider.auth.status === "unauthenticated" ? "Authentication required" : "Warning");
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
  runtimeMode,
  cwd,
  align,
  placement,
  escapeInterceptRef,
  ultrathinkEnabled,
  onToggleUltrathink,
  onSelectModel,
  onChangeInteractionMode,
  onChangeRuntimeMode,
  onClose,
}: ModelPickerPopoverProps) {
  const favorites = useCockpitStore((state) => state.settings?.favorites ?? null);
  const toggleModelFavorite = useCockpitStore((state) => state.toggleModelFavorite);
  const openSettingsModal = useCockpitStore((state) => state.openSettingsModal);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const railButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const optionsContainerRef = useRef<HTMLDivElement | null>(null);
  const permissionsContainerRef = useRef<HTMLDivElement | null>(null);
  const permissionsButtonRef = useRef<HTMLButtonElement | null>(null);

  const anchorKey = `${align}:${placement}`;
  const [shiftState, setShiftState] = useState<{
    readonly anchorKey: string;
    readonly shiftX: number;
  }>({ anchorKey, shiftX: 0 });
  const shiftX = shiftState.anchorKey === anchorKey ? shiftState.shiftX : 0;
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [legacyExpandedOverride, setLegacyExpandedOverride] = useState<boolean | null>(null);
  const [permissionsMenuOpen, setPermissionsMenuOpen] = useState(false);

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
      const matched = groupedByCanonical.get(key) ?? [];
      if (matched.length === 0) {
        if (key === "glm") {
          entries.push({
            id: UNCONFIGURED_GLM_RAIL_ID,
            kind: "unconfigured-glm",
            canonicalKey: "glm",
            label: "GLM (Z.AI)",
            provider: null,
            accentColor: "var(--provider-glm)",
            statusDotColor: null,
            dimmed: true,
            title: "GLM (Z.AI): Not configured",
          });
        }
        continue;
      }
      for (const provider of matched) {
        const label = getProviderLabel(provider, key);
        const health = getProviderRailHealth(provider, label);
        entries.push({
          id: provider.instanceId,
          kind: "provider",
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
      const health = getProviderRailHealth(provider, label);
      entries.push({
        id: provider.instanceId,
        kind: "provider",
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
  }, [providers]);

  const allProviderRowsByInstance = useMemo(() => {
    const map = new Map<string, ReadonlyArray<PickerModelRow>>();
    for (const entry of railEntries) {
      if (!entry.provider) continue;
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
      (entry) => entry.provider?.enabled && entry.provider.status !== "disabled",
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
        title: `${label} is disabled`,
        detail:
          browsedProvider.message ??
          `Enable ${label} in Provider Settings to select models from this provider.`,
        replaceList: true,
      };
    }
    if (browsedProvider.auth.status === "unauthenticated") {
      return {
        title: `${label} needs authentication`,
        detail:
          browsedProvider.message ??
          browsedProvider.unavailableReason ??
          `Sign in to ${label} in Provider Settings to run prompts.`,
        replaceList: currentProviderRows.length === 0,
      };
    }
    if (currentProviderRows.length === 0) {
      return {
        title: `No ${label} models available`,
        detail:
          browsedProvider.unavailableReason ??
          browsedProvider.message ??
          `Check ${label} configuration or refresh models in Provider Settings.`,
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
  ]);

  const visibleRows = useMemo<ReadonlyArray<PickerModelRow>>(() => {
    if (isSearching) {
      const tokens = normalizedQuery.split(/\s+/u).filter(Boolean);
      const nonLegacyMatches: PickerModelRow[] = [];
      const legacyMatches: PickerModelRow[] = [];
      for (const entry of railEntries) {
        if (!entry.provider || !entry.provider.enabled || entry.provider.status === "disabled") {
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

    if (activeRailId === UNCONFIGURED_GLM_RAIL_ID || providerActionNotice?.replaceList) {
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
  const hasQuotaWindows = useMemo(
    () => selectProviderQuotaWindows(quotaProvider).length > 0,
    [quotaProvider],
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clamps horizontal popover translateX within viewport gutters on mount, alignment/placement change, and window resize
  useLayoutEffect(() => {
    const clampToViewport = () => {
      const el = popoverRef.current;
      const viewportWidth = globalThis.window?.innerWidth;
      if (!el || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const currentShift = parseTranslateX(el.style.transform);
      const baseLeft = rect.left - currentShift;
      const baseRight = rect.right - currentShift;
      const maxRight = viewportWidth - VIEWPORT_GUTTER_PX;
      let nextShift = 0;
      if (rect.width > viewportWidth - VIEWPORT_GUTTER_PX * 2 || baseLeft < VIEWPORT_GUTTER_PX) {
        nextShift = VIEWPORT_GUTTER_PX - baseLeft;
      } else if (baseRight > maxRight) {
        nextShift = maxRight - baseRight;
      }
      const clampedShift = Math.abs(nextShift) < 1e-6 ? 0 : nextShift;
      setShiftState((prev) =>
        prev.anchorKey === anchorKey && prev.shiftX === clampedShift
          ? prev
          : { anchorKey, shiftX: clampedShift },
      );
    };

    clampToViewport();
    globalThis.window?.addEventListener("resize", clampToViewport);
    return () => {
      globalThis.window?.removeEventListener("resize", clampToViewport);
    };
  }, [anchorKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search input once when the popover mounts
  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers capture-phase Escape interceptor and outside-click dismissal for the nested permissions menu
  useEffect(() => {
    escapeInterceptRef.current = () => {
      if (!permissionsMenuOpen) return false;
      setPermissionsMenuOpen(false);
      permissionsButtonRef.current?.focus();
      return true;
    };
    if (!permissionsMenuOpen) {
      return () => {
        escapeInterceptRef.current = null;
      };
    }
    const handleMouseDown = (event: MouseEvent) => {
      if (
        permissionsContainerRef.current &&
        !permissionsContainerRef.current.contains(event.target as Node)
      ) {
        setPermissionsMenuOpen(false);
      }
    };
    globalThis.document?.addEventListener("mousedown", handleMouseDown);
    return () => {
      escapeInterceptRef.current = null;
      globalThis.document?.removeEventListener("mousedown", handleMouseDown);
    };
  }, [escapeInterceptRef, permissionsMenuOpen]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches capture-phase Ctrl+1..9 quick-select listener using event.code for AZERTY safety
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

  const activeRuntimeOption =
    RUNTIME_MODE_OPTIONS.find((option) => option.id === runtimeMode) ?? RUNTIME_MODE_OPTIONS[0];

  const renderModelRow = (row: PickerModelRow, visibleIndex: number) => {
    const isHighlighted = effectiveHighlightedRow?.key === row.key;
    const isDuplicateName = (duplicateNames.get(row.model.name) ?? 0) > 1;
    const disambiguationTag = isDuplicateName
      ? row.model.subProvider || row.providerLabel || row.model.slug
      : null;
    const shortcutNum = visibleIndex < 9 ? visibleIndex + 1 : null;

    return (
      <div
        key={row.key}
        role="option"
        aria-selected={row.isSelected}
        data-model-row={row.key}
        data-model-index={visibleIndex}
        data-highlighted={isHighlighted ? "true" : "false"}
        onMouseEnter={() => setHighlightedKey(row.key)}
        className={`group flex h-8 items-center gap-1.5 rounded-lg px-2 transition-colors ${
          isHighlighted
            ? "bg-[var(--surface-hover)] text-[var(--ink-primary)]"
            : row.isSelected
              ? "text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
              : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <button
          type="button"
          tabIndex={-1}
          // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title surfaces full model slug on hover
          title={`${row.model.name} (${row.model.slug})`}
          onClick={() => commitModelSelection(row, { close: true })}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-[13px] font-normal focus:outline-none"
        >
          <ProviderIcon
            provider={row.provider.driver || row.provider.instanceId}
            providerName={row.provider.displayName}
            size={15}
            colored
          />
          <span className="min-w-0 truncate">{row.model.name}</span>
          {disambiguationTag ? (
            <span className="shrink-0 text-[10px] text-[var(--ink-muted)]">
              {disambiguationTag}
            </span>
          ) : null}
          {row.model.badge === "new" ? (
            <span className="shrink-0 rounded-full bg-[var(--status-success-surface)] px-1.5 py-px text-[9px] font-semibold tracking-wide text-[var(--status-success)] uppercase">
              New
            </span>
          ) : null}
          {row.isSelected ? (
            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]" aria-hidden="true" />
          ) : null}
        </button>

        <button
          type="button"
          tabIndex={-1}
          aria-label={row.isFavorite ? `Unstar ${row.model.name}` : `Star ${row.model.name}`}
          aria-pressed={row.isFavorite}
          onClick={(event) => {
            event.stopPropagation();
            void toggleModelFavorite(row.providerId, row.model.slug, !row.isFavorite).catch(
              () => undefined,
            );
          }}
          className={`shrink-0 cursor-pointer rounded-md p-0.5 transition-opacity ${
            isFavoritesView
              ? "text-[var(--status-needs-you)] opacity-0 group-hover:opacity-100 focus:opacity-100"
              : row.isFavorite
                ? "text-[var(--status-needs-you)] opacity-90 hover:opacity-100"
                : "text-[var(--ink-muted)] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-[var(--status-needs-you)]"
          }`}
        >
          <Star
            className="h-3.5 w-3.5"
            fill={row.isFavorite ? "currentColor" : "none"}
            aria-hidden="true"
          />
        </button>

        {shortcutNum !== null ? (
          <kbd
            aria-hidden="true"
            className="shrink-0 rounded bg-white/[0.07] px-1.5 py-0.5 font-sans text-[10px] font-medium text-[var(--ink-muted)]"
          >
            Ctrl+{shortcutNum}
          </kbd>
        ) : null}
      </div>
    );
  };

  const showLegacySection =
    !isSearching &&
    activeRailId !== FAVORITES_RAIL_ID &&
    activeRailId !== UNCONFIGURED_GLM_RAIL_ID &&
    !providerActionNotice?.replaceList &&
    providerSplitRows.legacy.length > 0;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Model and execution settings"
      style={shiftX !== 0 ? { transform: `translateX(${shiftX}px)` } : undefined}
      className={`absolute z-50 w-[560px] max-w-[calc(100vw-24px)] rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-popover)] ${
        placement === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5"
      } ${align === "right" ? "right-0" : "left-0"}`}
    >
      <div className="flex h-[356px] max-sm:h-auto max-sm:max-h-[70vh] max-sm:flex-col">
        {/* Pane 1 — Left Provider Icon Rail */}
        <div
          role="tablist"
          aria-label="Model providers"
          aria-orientation="vertical"
          onKeyDown={handleRailKeyDown}
          className="flex w-11 shrink-0 flex-col items-center gap-1 rounded-tl-xl border-r border-white/[0.06] bg-[var(--surface-rail)] py-2 max-sm:w-full max-sm:flex-row max-sm:overflow-x-auto max-sm:rounded-t-xl max-sm:border-r-0 max-sm:border-b max-sm:px-2"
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
            aria-label="Favorites"
            // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title surfaces rail label on hover
            title={
              pickableFavoriteRows.length > 0
                ? `Favorites (${pickableFavoriteRows.length})`
                : "Favorites"
            }
            onClick={() => selectRailTab(FAVORITES_RAIL_ID)}
            className={`relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--surface-hover)] ${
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
            className="my-0.5 h-px w-5 shrink-0 bg-white/[0.06] max-sm:mx-0.5 max-sm:my-0 max-sm:h-5 max-sm:w-px"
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
                // oxlint-disable-next-line t3code/no-native-title-tooltip -- cockpit has no Tooltip primitive; title exposes provider health status on hover
                title={entry.title}
                data-rail-provider={entry.canonicalKey}
                data-unconfigured={entry.kind === "unconfigured-glm" ? "true" : undefined}
                onClick={() => selectRailTab(entry.id)}
                className={`relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--surface-hover)] ${
                  isActive
                    ? "text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                } ${entry.dimmed ? "opacity-60" : ""}`}
              >
                {entry.kind === "unconfigured-glm" ? (
                  <GlmIcon size={18} colored />
                ) : (
                  <ProviderIcon
                    provider={entry.provider?.driver || entry.provider?.instanceId}
                    providerName={entry.provider?.displayName}
                    size={18}
                    colored
                  />
                )}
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
            <div className="flex h-7 items-center gap-2 border-b border-white/[0.06] pb-1.5">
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
                placeholder="Search models..."
                aria-label="Search models"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
              {searchQuery.length > 0 ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchQuery("");
                    setHighlightedKey(null);
                    searchInputRef.current?.focus();
                  }}
                  className="shrink-0 cursor-pointer rounded-md p-0.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>

          <div
            ref={listContainerRef}
            role="listbox"
            aria-label="Available models"
            className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-1.5"
          >
            {!isSearching && activeRailId === UNCONFIGURED_GLM_RAIL_ID ? (
              <div className="flex h-full flex-col items-center justify-center gap-2.5 px-4 text-center">
                <GlmIcon size={24} colored />
                <div className="space-y-1">
                  <p className="text-xs font-medium text-[var(--ink-primary)]">
                    GLM (Z.AI) isn&apos;t configured yet
                  </p>
                  <p className="text-[11px] leading-relaxed text-[var(--ink-muted)]">
                    Connect GLM in Provider Settings to use Z.AI models here.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleOpenProviderSettings}
                  className="cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                >
                  Configure GLM in Settings
                </button>
              </div>
            ) : providerActionNotice?.replaceList ? (
              <div className="flex h-full flex-col items-center justify-center gap-2.5 px-4 text-center">
                <div className="space-y-1">
                  <p className="text-xs font-medium text-[var(--ink-primary)]">
                    {providerActionNotice.title}
                  </p>
                  <p className="text-[11px] leading-relaxed text-[var(--ink-muted)]">
                    {providerActionNotice.detail}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleOpenProviderSettings}
                  className="cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                >
                  Open Provider Settings
                </button>
              </div>
            ) : !isSearching && activeRailId === FAVORITES_RAIL_ID && visibleRows.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
                <Star className="h-5 w-5 text-[var(--ink-muted)]" aria-hidden="true" />
                <p className="text-xs font-medium text-[var(--ink-primary)]">
                  No favorite models yet
                </p>
                <p className="text-[11px] text-[var(--ink-muted)]">
                  Star any model from a provider tab to pin it here.
                </p>
              </div>
            ) : visibleRows.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center">
                <p className="text-xs font-medium text-[var(--ink-secondary)]">
                  No matching models
                </p>
                <p className="text-[11px] text-[var(--ink-muted)]">
                  Try another search term or pick a provider on the left.
                </p>
              </div>
            ) : (
              <>
                {providerActionNotice && !providerActionNotice.replaceList ? (
                  <div className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--status-needs-you)]/35 bg-[var(--status-needs-you-surface)] px-2.5 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-[11px] font-medium text-[var(--ink-primary)]">
                        {providerActionNotice.title}
                      </p>
                      <p className="truncate text-[10px] text-[var(--ink-muted)]">
                        {providerActionNotice.detail}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleOpenProviderSettings}
                      className="shrink-0 cursor-pointer rounded-md border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-1 text-[10px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                    >
                      Open Provider Settings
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
                      className="mt-1 flex w-full cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                    >
                      <span>
                        Older models ({providerSplitRows.legacy.length}){" "}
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
          aria-label="Model options"
          className="flex w-[198px] shrink-0 flex-col rounded-tr-xl border-l border-white/[0.06] bg-[var(--surface-popover)] max-sm:w-full max-sm:rounded-none max-sm:border-t max-sm:border-l-0"
        >
          <div className="shrink-0 px-3 pt-2 pb-1.5">
            <div className="flex h-7 items-center border-b border-white/[0.06] pb-1.5">
              <span
                data-options-header="true"
                className="truncate text-xs font-medium text-[var(--ink-secondary)]"
              >
                {previewRow ? previewRow.model.shortName || previewRow.model.name : "Model options"}
              </span>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2 pb-2">
            {previewRow && (previewOptionDescriptors.length > 0 || previewSupportsUltrathink) ? (
              <>
                {previewOptionDescriptors.map((descriptor) => {
                  const currentValue = getOptionValue(previewResolvedOptions, descriptor.id);
                  if (descriptor.type === "boolean") {
                    const checked =
                      typeof currentValue === "boolean"
                        ? currentValue
                        : Boolean(descriptor.currentValue);
                    return (
                      <div
                        key={descriptor.id}
                        className="flex h-7 items-center justify-between gap-2 rounded-md px-2"
                      >
                        <span className="truncate text-[13px] text-[var(--ink-secondary)]">
                          {descriptor.label}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={checked}
                          aria-label={descriptor.label}
                          onClick={() => handlePreviewOptionChange(descriptor.id, !checked)}
                          className={`shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors ${
                            checked
                              ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                              : "bg-white/[0.05] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                          }`}
                        >
                          {checked ? "On" : "Off"}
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
                      <p className="px-2 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                        {descriptor.label}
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
                              className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
                                choice.description ? "py-1.5" : "h-7"
                              } ${
                                selected
                                  ? "bg-[var(--surface-hover)] font-medium text-[var(--ink-primary)]"
                                  : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                              }`}
                            >
                              <span className="min-w-0">
                                <span className="block truncate">{choice.label}</span>
                                {choice.description ? (
                                  <span className="block truncate text-[10px] font-normal text-[var(--ink-muted)]">
                                    {choice.description}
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
                  <div className="border-t border-white/[0.06] pt-2">
                    <div className="flex h-7 items-center justify-between gap-2 rounded-md px-2">
                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[13px] text-[var(--ink-secondary)]">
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
                        className={`shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors ${
                          previewUltrathinkActive
                            ? "bg-[var(--provider-claude)]/20 text-[var(--provider-claude)]"
                            : "bg-white/[0.05] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-secondary)]"
                        }`}
                      >
                        {previewUltrathinkActive ? "On" : "Off"}
                      </button>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="px-2 py-2 text-[11px] text-[var(--ink-muted)]">
                No configurable options for this model.
              </p>
            )}
          </div>

          {hasQuotaWindows ? (
            <div className="shrink-0 border-t border-white/[0.06] px-3 py-2">
              <QuotaMicroBars provider={quotaProvider} layout="stacked" />
            </div>
          ) : null}
        </div>
      </div>

      {/* Bottom Footer */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 rounded-b-xl border-t border-white/[0.06] bg-[var(--surface-rail)]/80 px-2.5">
        <div ref={permissionsContainerRef} className="relative flex items-center">
          {onChangeRuntimeMode ? (
            <>
              <button
                ref={permissionsButtonRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={permissionsMenuOpen}
                aria-label="Runtime permission mode"
                onClick={() => setPermissionsMenuOpen((prev) => !prev)}
                className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-transparent px-2 text-xs font-medium transition-colors ${
                  permissionsMenuOpen
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <Shield className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{activeRuntimeOption?.label ?? runtimeMode}</span>
                <ChevronUp
                  className="h-3 w-3 shrink-0 text-[var(--ink-muted)]"
                  aria-hidden="true"
                />
              </button>

              {permissionsMenuOpen ? (
                <div
                  role="menu"
                  aria-label="Runtime permission modes"
                  className="absolute bottom-full left-0 z-50 mb-1.5 w-[272px] max-w-[calc(100vw-36px)] rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
                >
                  {RUNTIME_MODE_OPTIONS.map((option) => {
                    const selected = runtimeMode === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          onChangeRuntimeMode(option.id);
                          setPermissionsMenuOpen(false);
                          permissionsButtonRef.current?.focus();
                        }}
                        className={`flex w-full cursor-pointer items-start justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                          selected
                            ? "bg-[var(--surface-hover)] text-[var(--ink-primary)]"
                            : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-[var(--ink-primary)]">
                            {option.label}
                          </p>
                          <p className="text-[11px] leading-snug text-[var(--ink-muted)]">
                            {option.description}
                          </p>
                        </div>
                        {selected ? (
                          <Check
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-primary)]"
                            aria-hidden="true"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </>
          ) : (
            <span className="font-mono text-[10px] text-[var(--ink-muted)]">
              ↑↓ Navigate · ↵ Pick · Ctrl+1–9
            </span>
          )}
        </div>

        {onChangeInteractionMode ? (
          <div
            role="group"
            aria-label="Interaction mode"
            className="inline-flex items-center rounded-lg bg-white/[0.05] p-0.5"
          >
            {INTERACTION_MODE_OPTIONS.map((option) => {
              const selected = interactionMode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onChangeInteractionMode(option.id)}
                  className={`cursor-pointer rounded-md px-2.5 py-0.5 text-xs transition-colors ${
                    selected
                      ? "bg-[var(--surface-elevated)] font-medium text-[var(--ink-primary)]"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
