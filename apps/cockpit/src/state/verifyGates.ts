import type {
  WireApprovedVerifyGate,
  WireProjectSettingsOverrides,
  WireServerSettings,
  WireServerUpdateSettingsInput,
  WireVerifyGateDefinition,
} from "@hobotnica/contracts/cockpitWireTypes";

export const VERIFY_GATE_DEFAULT_CWD = ".";
export const VERIFY_GATE_DEFAULT_TIMEOUT_MS = 60_000;
export const VERIFY_GATE_MIN_TIMEOUT_MS = 100;
export const VERIFY_GATE_MAX_TIMEOUT_MS = 600_000;
export const VERIFY_GATE_DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const VERIFY_GATE_MIN_MAX_CONSECUTIVE_FAILURES = 1;
export const VERIFY_GATE_MAX_CONSECUTIVE_FAILURES = 10;

export type BoundedIntValidation =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string };

export function parseBoundedVerifyGateInt(
  raw: string,
  min: number,
  max: number,
  label: string,
): BoundedIntValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: `${label} is required (${min} to ${max}).` };
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    return { ok: false, error: `${label} must be a whole number between ${min} and ${max}.` };
  }
  return { ok: true, value };
}

export interface ResolvedVerifyGateDefinition {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly isolatedCheckout: boolean;
  readonly maxConsecutiveFailures: number;
  readonly requireBefore: NonNullable<WireVerifyGateDefinition["requireBefore"]>;
  readonly autoRunOn: NonNullable<WireVerifyGateDefinition["autoRunOn"]>;
}

export function resolveVerifyGateDefinition(
  gate: WireVerifyGateDefinition,
): ResolvedVerifyGateDefinition {
  return {
    name: gate.name,
    command: gate.command,
    cwd: gate.cwd ?? VERIFY_GATE_DEFAULT_CWD,
    timeoutMs: gate.timeoutMs ?? VERIFY_GATE_DEFAULT_TIMEOUT_MS,
    isolatedCheckout: gate.isolatedCheckout ?? false,
    maxConsecutiveFailures:
      gate.maxConsecutiveFailures ?? VERIFY_GATE_DEFAULT_MAX_CONSECUTIVE_FAILURES,
    requireBefore: [...new Set(gate.requireBefore)].sort(),
    autoRunOn: [...new Set(gate.autoRunOn)].sort(),
  };
}

// Key order and defaults must match the server's verifyGateDefinitionHash or approvals are rejected.
export async function computeVerifyGateHash(
  gate: WireVerifyGateDefinition,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<string> {
  const { requireBefore, autoRunOn, ...definition } = resolveVerifyGateDefinition(gate);
  const canonical = JSON.stringify({
    ...definition,
    ...(requireBefore.length ? { requireBefore } : {}),
    ...(autoRunOn.length ? { autoRunOn } : {}),
  });
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function pickVerifyGateDefinition(gate: WireVerifyGateDefinition): WireVerifyGateDefinition {
  return {
    name: gate.name,
    command: gate.command,
    ...(gate.cwd === undefined ? {} : { cwd: gate.cwd }),
    ...(gate.timeoutMs === undefined ? {} : { timeoutMs: gate.timeoutMs }),
    ...(gate.isolatedCheckout === undefined ? {} : { isolatedCheckout: gate.isolatedCheckout }),
    ...(gate.maxConsecutiveFailures === undefined
      ? {}
      : { maxConsecutiveFailures: gate.maxConsecutiveFailures }),
    ...(gate.requireBefore?.length ? { requireBefore: gate.requireBefore } : {}),
    ...(gate.autoRunOn?.length ? { autoRunOn: gate.autoRunOn } : {}),
  };
}

export function toApprovedVerifyGate(
  gate: WireVerifyGateDefinition,
  definitionHash: string,
  approvedAt: string,
): WireApprovedVerifyGate {
  return { ...pickVerifyGateDefinition(gate), definitionHash, approvedAt };
}

export function upsertApprovedGate(
  gates: ReadonlyArray<WireApprovedVerifyGate>,
  next: WireApprovedVerifyGate,
  replaceName: string = next.name,
): ReadonlyArray<WireApprovedVerifyGate> {
  const index = gates.findIndex((gate) => gate.name === replaceName);
  if (index === -1) return [...gates.filter((gate) => gate.name !== next.name), next];
  return gates.flatMap((gate, gateIndex) =>
    gateIndex === index ? [next] : gate.name === next.name ? [] : [gate],
  );
}

// Known override keys missing from a project entry are cleared server-side, so resend the whole entry.
export function buildVerifyGatesPatch(
  settings: WireServerSettings | null,
  projectId: string,
  verifyGates: ReadonlyArray<WireApprovedVerifyGate>,
): WireServerUpdateSettingsInput["patch"] {
  const {
    providerInstances: _preservedServerSide,
    sourceControlWritingStyle,
    ...entry
  } = (settings?.projectSettingsOverrides?.[projectId] ?? {}) as WireProjectSettingsOverrides & {
    readonly providerInstances?: unknown;
  };
  // The patch schema rejects the legacy string writing style, so only the structured form round-trips.
  return {
    projectSettingsOverrides: {
      [projectId]: {
        ...entry,
        ...(sourceControlWritingStyle === undefined || typeof sourceControlWritingStyle === "string"
          ? {}
          : { sourceControlWritingStyle }),
        verifyGates,
      },
    },
  };
}

export interface VerifyGateFieldChange {
  readonly field: keyof ResolvedVerifyGateDefinition;
  readonly approved: string;
  readonly proposed: string;
}

export function diffVerifyGateDefinitions(
  approved: WireVerifyGateDefinition,
  proposed: WireVerifyGateDefinition,
): ReadonlyArray<VerifyGateFieldChange> {
  const left = resolveVerifyGateDefinition(approved);
  const right = resolveVerifyGateDefinition(proposed);
  return (Object.keys(left) as Array<keyof ResolvedVerifyGateDefinition>).flatMap((field) =>
    String(left[field]) === String(right[field])
      ? []
      : [
          {
            field,
            approved: String(left[field]) || "None",
            proposed: String(right[field]) || "None",
          },
        ],
  );
}
