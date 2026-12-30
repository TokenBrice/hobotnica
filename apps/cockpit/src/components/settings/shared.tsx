import type {
  WireModelSelection,
  WireProviderInstanceConfig,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  CANONICAL_PROVIDER_META,
  findProviderForCanonicalKey,
  type CanonicalProviderKey,
} from "../../state/providerOptions.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";

interface CanonicalProviderCardSpec {
  readonly key: CanonicalProviderKey;
  readonly defaultLabel: string;
  readonly loginCommand: string;
}

export const CANONICAL_SETTINGS_PROVIDERS: ReadonlyArray<CanonicalProviderCardSpec> = [
  { key: "codex", defaultLabel: "Codex", loginCommand: CANONICAL_PROVIDER_META.codex.loginCommand },
  {
    key: "claude",
    defaultLabel: "Claude",
    loginCommand: CANONICAL_PROVIDER_META.claude.loginCommand,
  },
  { key: "gemini", defaultLabel: "Antigravity", loginCommand: "" },
  { key: "glm", defaultLabel: "GLM (Z.AI)", loginCommand: "" },
  { key: "grok", defaultLabel: "Grok", loginCommand: CANONICAL_PROVIDER_META.grok.loginCommand },
  { key: "deepseek", defaultLabel: "DeepSeek", loginCommand: "" },
];

export interface CanonicalSettingsProviderRow {
  readonly spec: CanonicalProviderCardSpec;
  readonly provider: WireProviderStatus | null;
}

export interface PartitionedSettingsProviders {
  readonly canonicalRows: ReadonlyArray<CanonicalSettingsProviderRow>;
  readonly customProviders: ReadonlyArray<WireProviderStatus>;
  readonly readyCount: number;
  readonly totalCount: number;
}

export function partitionSettingsProviders(
  providers: ReadonlyArray<WireProviderStatus>,
  instances?: Readonly<Record<string, WireProviderInstanceConfig>>,
): PartitionedSettingsProviders {
  const canonicalRows = CANONICAL_SETTINGS_PROVIDERS.map((spec) => ({
    spec,
    provider: findProviderForCanonicalKey(providers, spec.key, instances),
  }));
  const matchedIds = new Set(
    canonicalRows
      .map((row) => row.provider?.instanceId)
      .filter((id): id is string => typeof id === "string"),
  );
  const customProviders = providers.filter((provider) => !matchedIds.has(provider.instanceId));
  const totalCount = canonicalRows.length + customProviders.length;
  let readyCount = 0;
  for (const { provider } of canonicalRows) {
    if (provider !== null && provider.enabled && provider.status === "ready") readyCount += 1;
  }
  for (const provider of customProviders) {
    if (provider.enabled && provider.status === "ready") readyCount += 1;
  }
  return { canonicalRows, customProviders, readyCount, totalCount };
}

/** Status voice shared by stamps, notes, and stripes in the settings console stylesheet. */
export type SettingsTone = "ready" | "warn" | "fail" | "muted" | "info" | "brand";

type SettingsPatch = Parameters<
  ReturnType<typeof useCockpitStore.getState>["updateSettings"]
>[0]["patch"];

export const SettingsDrafts = createContext<Set<symbol> | null>(null);

export function useSettingsDraft(dirty: boolean) {
  const drafts = useContext(SettingsDrafts);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- publish all mounted drafts to the store before the next global shortcut
  useLayoutEffect(() => {
    if (!dirty || !drafts) return;
    const token = Symbol();
    drafts.add(token);
    if (drafts.size === 1) useCockpitStore.getState().setSettingsDirty(true);
    return () => {
      drafts.delete(token);
      if (drafts.size === 0) useCockpitStore.getState().setSettingsDirty(false);
    };
  }, [dirty, drafts]);
}

export function useSettingsPatch(onActionError: (message: string | null) => void) {
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [savingFields, setSavingFields] = useState(() => new Set<string>());
  const savingFieldsRef = useRef<Set<string>>(new Set());
  const onActionErrorRef = useRef(onActionError);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- keeps latest error callback in ref so runPatch stays referentially stable for window listeners
  useLayoutEffect(() => {
    onActionErrorRef.current = onActionError;
  });

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- ignores late async callbacks and state updates after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runPatch = useCallback(
    async (
      fieldKey: string,
      patch: SettingsPatch,
      options?: {
        readonly onSuccess?: () => void;
        readonly onError?: (message: string) => void;
      },
    ) => {
      if (savingFieldsRef.current.has(fieldKey)) return;
      savingFieldsRef.current.add(fieldKey);
      setSavingFields(new Set(savingFieldsRef.current));
      onActionErrorRef.current(null);
      try {
        await updateSettings({ patch });
        if (mountedRef.current) options?.onSuccess?.();
      } catch (error) {
        if (!mountedRef.current) return;
        const message = errorMessageOf(error);
        if (options?.onError) options.onError(message);
        else onActionErrorRef.current(message);
      } finally {
        savingFieldsRef.current.delete(fieldKey);
        if (mountedRef.current) {
          setSavingFields(new Set(savingFieldsRef.current));
        }
      }
    },
    [updateSettings],
  );

  return { savingFields, runPatch };
}

interface SettingsGroupProps {
  readonly id: string;
  readonly icon: ReactNode;
  readonly title: string;
  readonly description?: ReactNode | undefined;
  readonly meta?: ReactNode | undefined;
  /** Pads the body evenly when it holds free content rather than rows. */
  readonly padded?: boolean | undefined;
  readonly children: ReactNode;
}

export function settingsGroupTitleId(id: string): string {
  return `${id}-title`;
}

function settingsGroupDescriptionId(id: string): string {
  return `${id}-desc`;
}

/** A titled console panel; rows inside it split by hairlines. */
export function SettingsGroup({
  id,
  icon,
  title,
  description,
  meta,
  padded,
  children,
}: SettingsGroupProps) {
  return (
    <section id={id} aria-labelledby={settingsGroupTitleId(id)} className="stg-group">
      <header className="stg-group-head">
        <span className="stg-group-icon" aria-hidden="true">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <h3 id={settingsGroupTitleId(id)} className="stg-group-title">
            {title}
          </h3>
          {description ? (
            <p id={settingsGroupDescriptionId(id)} className="stg-group-desc">
              {description}
            </p>
          ) : null}
        </div>
        {meta ? <div className="stg-group-meta">{meta}</div> : null}
      </header>
      <div className="stg-group-body" data-pad={padded ? "block" : undefined}>
        {children}
      </div>
    </section>
  );
}

interface SettingsRowProps {
  readonly label: ReactNode;
  /** Renders the label as a `<label>` for this control id. */
  readonly labelFor?: string | undefined;
  readonly labelId?: string | undefined;
  readonly description?: ReactNode | undefined;
  readonly descriptionId?: string | undefined;
  readonly control?: ReactNode | undefined;
  /** Full-width content under the label and control, such as feedback. */
  readonly footer?: ReactNode | undefined;
  /** Puts the control under the label even on wide panels. */
  readonly stacked?: boolean | undefined;
  /** Hangs the row off the one above it as a dependent option. */
  readonly nested?: boolean | undefined;
  readonly onTextClick?: (() => void) | undefined;
}

export function SettingsRow({
  label,
  labelFor,
  labelId,
  description,
  descriptionId,
  control,
  footer,
  stacked,
  nested,
  onTextClick,
}: SettingsRowProps) {
  return (
    <div
      className="stg-row"
      data-layout={stacked ? "stack" : undefined}
      data-nested={nested ? "true" : undefined}
    >
      <div className="stg-row-main">
        <div
          className="stg-row-text"
          data-toggles={onTextClick ? "true" : undefined}
          onClick={onTextClick}
        >
          {labelFor ? (
            <label id={labelId} htmlFor={labelFor} className="stg-row-label">
              {label}
            </label>
          ) : (
            <div id={labelId} className="stg-row-label">
              {label}
            </div>
          )}
          {description ? (
            <p id={descriptionId} className="stg-row-desc">
              {description}
            </p>
          ) : null}
        </div>
        {control ? <div className="stg-row-control">{control}</div> : null}
      </div>
      {footer}
    </div>
  );
}

interface SettingsSwitchRowProps {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled?: boolean | undefined;
  readonly nested?: boolean | undefined;
  readonly toggleOnLabelClick?: boolean | undefined;
  readonly onToggle: (nextChecked: boolean) => void;
}

export function SettingsSwitchRow({
  id,
  title,
  description,
  checked,
  disabled,
  nested,
  toggleOnLabelClick = true,
  onToggle,
}: SettingsSwitchRowProps) {
  const t = useT("preferences");
  const labelId = `${id}-label`;
  const descId = `${id}-desc`;
  return (
    <SettingsRow
      label={title}
      labelId={labelId}
      description={description}
      descriptionId={descId}
      nested={nested}
      onTextClick={disabled || !toggleOnLabelClick ? undefined : () => onToggle(!checked)}
      control={
        <span className="stg-switch-wrap">
          <span className="stg-switch-state" data-on={checked} aria-hidden="true">
            {checked ? t("On") : t("Off")}
          </span>
          <button
            id={id}
            type="button"
            role="switch"
            aria-checked={checked}
            aria-labelledby={labelId}
            aria-describedby={descId}
            disabled={disabled}
            onClick={() => onToggle(!checked)}
            className="stg-switch"
          >
            <span aria-hidden="true" className="stg-switch-knob" />
          </button>
        </span>
      }
    />
  );
}

export interface SegmentedOption<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly icon?: ReactNode | undefined;
  /** Secondary mono readout after the label, such as a width. */
  readonly hint?: string | undefined;
  /** Decoration above the label in the tiles variant. */
  readonly preview?: ReactNode | undefined;
}

interface SegmentedControlProps<T extends string> {
  readonly label: string;
  readonly value: T;
  readonly options: ReadonlyArray<SegmentedOption<T>>;
  readonly disabled?: boolean | undefined;
  readonly variant?: "tiles" | undefined;
  readonly onSelect: (next: T) => void;
}

/** Mutually exclusive toggle buttons; option labels are static copy translated here. */
export function SegmentedControl<T extends string>({
  label,
  value,
  options,
  disabled,
  variant,
  onSelect,
}: SegmentedControlProps<T>) {
  const t = useT("preferences");
  return (
    <div role="group" aria-label={label} className="stg-seg" data-variant={variant}>
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={selected}
            disabled={disabled}
            onClick={() => {
              if (!selected) onSelect(option.id);
            }}
            className="stg-seg-btn"
          >
            {option.preview}
            {option.icon}
            <span>{t(option.label)}</span>
            {option.hint ? <span className="stg-seg-hint">{option.hint}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function SettingsStamp({
  tone,
  icon,
  mono,
  children,
}: {
  readonly tone: SettingsTone;
  readonly icon?: ReactNode | undefined;
  readonly mono?: boolean | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span className="stg-stamp" data-tone={tone} data-mono={mono ? "true" : undefined}>
      {icon}
      {children}
    </span>
  );
}

export function encodeModelSelectionKey(selection: WireModelSelection | null | undefined): string {
  if (!selection) return "";
  return `${selection.instanceId}\u0000${selection.model}`;
}

export function decodeModelSelectionKey(encoded: string): WireModelSelection | null {
  if (encoded.length === 0) return null;
  const separator = encoded.indexOf("\u0000");
  if (separator <= 0) return null;
  const instanceId = encoded.slice(0, separator);
  const model = encoded.slice(separator + 1);
  if (model.length === 0) return null;
  return { instanceId, model };
}
