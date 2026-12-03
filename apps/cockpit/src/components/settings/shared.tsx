import type { WireModelSelection } from "@hobotnica/contracts/cockpitWireTypes";
import { CANONICAL_PROVIDER_META, type CanonicalProviderKey } from "../../state/providerOptions.ts";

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

interface SettingsSwitchRowProps {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onToggle: (nextChecked: boolean) => void;
}

export function SettingsSwitchRow({
  id,
  title,
  description,
  checked,
  disabled,
  onToggle,
}: SettingsSwitchRowProps) {
  const labelId = `${id}-label`;
  const descId = `${id}-desc`;
  return (
    <div className="flex items-center justify-between gap-3 border-t border-[var(--hairline-subtle)] pt-3">
      <div
        className={disabled ? "opacity-60" : "cursor-pointer"}
        onClick={() => {
          if (!disabled) onToggle(!checked);
        }}
      >
        <div id={labelId} className="font-medium text-[var(--ink-primary)]">
          {title}
        </div>
        <div id={descId} className="text-2xs text-[var(--ink-muted)]">
          {description}
        </div>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descId}
        disabled={disabled}
        onClick={() => onToggle(!checked)}
        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          checked
            ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]"
            : "border-[var(--hairline-strong)] bg-[var(--surface-elevated)]"
        }`}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none block h-3.5 w-3.5 rounded-full transition-transform ${
            checked
              ? "translate-x-[18px] bg-[var(--accent-primary-foreground)]"
              : "translate-x-0.5 bg-[var(--ink-secondary)]"
          }`}
        />
      </button>
    </div>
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
