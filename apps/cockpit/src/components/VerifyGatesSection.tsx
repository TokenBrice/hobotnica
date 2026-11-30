import type {
  WireApprovedVerifyGate,
  WireProposedVerifyGate,
  WireVerifyGateDefinition,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, Copy } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  buildVerifyGatesPatch,
  computeVerifyGateHash,
  diffVerifyGateDefinitions,
  parseBoundedVerifyGateInt,
  resolveVerifyGateDefinition,
  toApprovedVerifyGate,
  upsertApprovedGate,
  VERIFY_GATE_DEFAULT_MAX_CONSECUTIVE_FAILURES,
  VERIFY_GATE_DEFAULT_TIMEOUT_MS,
  VERIFY_GATE_MAX_CONSECUTIVE_FAILURES,
  VERIFY_GATE_MAX_TIMEOUT_MS,
  VERIFY_GATE_MIN_MAX_CONSECUTIVE_FAILURES,
  VERIFY_GATE_MIN_TIMEOUT_MS,
} from "../state/verifyGates.ts";

const STATUS_BADGES: Readonly<
  Record<
    WireProposedVerifyGate["approvalStatus"],
    { readonly label: string; readonly className: string }
  >
> = {
  unapproved: {
    label: "Needs approval",
    className: "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]",
  },
  matches: {
    label: "Approved",
    className: "bg-[var(--status-success-surface)] text-[var(--status-success)]",
  },
  differs: {
    label: "Changed in hobotnica.json",
    className: "bg-[var(--status-failed-surface)] text-[var(--status-failed)]",
  },
};

const BUTTON_CLASS =
  "cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-45";
const INPUT_CLASS =
  "min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2 py-1 font-mono text-2xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none";

function nowIso(): string {
  return new Date().toISOString();
}

const COPIED_RESET_MS = 2_000;

function GateDefinition({
  gate,
  definitionHash,
}: {
  readonly gate: WireVerifyGateDefinition;
  readonly definitionHash: string;
}) {
  const resolved = resolveVerifyGateDefinition(gate);
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears pending copy-confirmation timer when the gate row unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-2xs">
      <dt className="text-[var(--ink-muted)]">Command</dt>
      <dd className="break-all font-mono text-[var(--ink-primary)]">{resolved.command}</dd>
      <dt className="text-[var(--ink-muted)]">Directory</dt>
      <dd className="break-all font-mono">{resolved.cwd}</dd>
      <dt className="text-[var(--ink-muted)]">Timeout</dt>
      <dd className="tabular-nums font-mono">{resolved.timeoutMs} ms</dd>
      <dt className="text-[var(--ink-muted)]">Isolated checkout</dt>
      <dd>{resolved.isolatedCheckout ? "Yes" : "No"}</dd>
      <dt className="text-[var(--ink-muted)]">Max consecutive failures</dt>
      <dd className="tabular-nums font-mono">{resolved.maxConsecutiveFailures}</dd>
      <dt className="text-[var(--ink-muted)]">Required before</dt>
      <dd>{resolved.requireBefore.join(", ") || "None"}</dd>
      <dt className="text-[var(--ink-muted)]">Auto-run on</dt>
      <dd>{resolved.autoRunOn.join(", ") || "None"}</dd>
      <dt className="text-[var(--ink-muted)]">SHA-256</dt>
      <dd className="flex min-w-0 items-start gap-1">
        <code data-definition-hash={definitionHash} className="min-w-0 break-all font-mono">
          {definitionHash}
        </code>
        <button
          type="button"
          data-copied={copied ? "true" : "false"}
          aria-label={`Copy definition hash for ${gate.name}`}
          onClick={() => {
            void globalThis.navigator?.clipboard
              ?.writeText(definitionHash)
              .then(() => {
                if (!mountedRef.current) return;
                setCopied(true);
                if (copiedTimerRef.current !== null) {
                  clearTimeout(copiedTimerRef.current);
                }
                copiedTimerRef.current = setTimeout(() => {
                  copiedTimerRef.current = null;
                  setCopied(false);
                }, COPIED_RESET_MS);
              })
              .catch(() => undefined);
          }}
          className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        </button>
      </dd>
    </dl>
  );
}

interface GateDraft {
  readonly originalName: string | null;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: string;
  readonly isolatedCheckout: boolean;
  readonly maxConsecutiveFailures: string;
  readonly requireBefore: NonNullable<WireVerifyGateDefinition["requireBefore"]>;
  readonly autoRunOn: NonNullable<WireVerifyGateDefinition["autoRunOn"]>;
}

const EMPTY_DRAFT: GateDraft = {
  originalName: null,
  name: "",
  command: "",
  cwd: ".",
  timeoutMs: String(VERIFY_GATE_DEFAULT_TIMEOUT_MS),
  isolatedCheckout: false,
  maxConsecutiveFailures: String(VERIFY_GATE_DEFAULT_MAX_CONSECUTIVE_FAILURES),
  requireBefore: [],
  autoRunOn: [],
};

function draftFromGate(gate: WireApprovedVerifyGate): GateDraft {
  const resolved = resolveVerifyGateDefinition(gate);
  return {
    originalName: gate.name,
    name: resolved.name,
    command: resolved.command,
    cwd: resolved.cwd,
    timeoutMs: String(resolved.timeoutMs),
    isolatedCheckout: resolved.isolatedCheckout,
    maxConsecutiveFailures: String(resolved.maxConsecutiveFailures),
    requireBefore: resolved.requireBefore,
    autoRunOn: resolved.autoRunOn,
  };
}

function parseDraft(draft: GateDraft): {
  readonly definition: WireVerifyGateDefinition | null;
  readonly timeoutError: string | null;
  readonly maxFailuresError: string | null;
} {
  const timeout = parseBoundedVerifyGateInt(
    draft.timeoutMs,
    VERIFY_GATE_MIN_TIMEOUT_MS,
    VERIFY_GATE_MAX_TIMEOUT_MS,
    "Timeout (ms)",
  );
  const maxFailures = parseBoundedVerifyGateInt(
    draft.maxConsecutiveFailures,
    VERIFY_GATE_MIN_MAX_CONSECUTIVE_FAILURES,
    VERIFY_GATE_MAX_CONSECUTIVE_FAILURES,
    "Max consecutive failures",
  );
  return {
    definition:
      timeout.ok && maxFailures.ok
        ? {
            name: draft.name.trim(),
            command: draft.command,
            cwd: draft.cwd.trim() || ".",
            timeoutMs: timeout.value,
            isolatedCheckout: draft.isolatedCheckout,
            maxConsecutiveFailures: maxFailures.value,
            requireBefore: draft.requireBefore,
            autoRunOn: draft.autoRunOn,
          }
        : null,
    timeoutError: timeout.ok ? null : timeout.error,
    maxFailuresError: maxFailures.ok ? null : maxFailures.error,
  };
}

function resolveProposalApprovalStatus(
  proposal: WireProposedVerifyGate,
  currentApproved: WireApprovedVerifyGate | undefined,
  hasLiveSettings: boolean,
): WireProposedVerifyGate["approvalStatus"] {
  if (!hasLiveSettings) return proposal.approvalStatus;
  if (currentApproved === undefined) return "unapproved";
  return currentApproved.definitionHash === proposal.definitionHash ? "matches" : "differs";
}

export function VerifyGatesSection({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const activeProjectId = useCockpitStore((state) =>
    state.activeThreadId === null
      ? null
      : (state.shell.threadsById[state.activeThreadId]?.projectId ?? null),
  );
  const settings = useCockpitStore((state) => state.settings);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const projects = Object.values(projectsById)
    .filter((project) => project.archivedAt == null)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const [chosenProjectId, setChosenProjectId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<GateDraft | null>(null);
  const [draftHash, setDraftHash] = useState<{
    readonly key: string;
    readonly hash: string;
  } | null>(null);

  const projectId =
    (chosenProjectId !== null && projectsById[chosenProjectId] ? chosenProjectId : null) ??
    (activeProjectId !== null && projectsById[activeProjectId] ? activeProjectId : null) ??
    projects.find((project) => (project.proposedVerifyGates?.length ?? 0) > 0)?.id ??
    projects[0]?.id ??
    null;
  if (projectId === null) return null;
  const project = projectsById[projectId]!;
  const proposals = project.proposedVerifyGates ?? [];
  const approved = settings?.projectSettingsOverrides?.[projectId]?.verifyGates ?? [];

  const saveGates = async (next: ReadonlyArray<WireApprovedVerifyGate>) => {
    setSaving(true);
    onActionError(null);
    try {
      await updateSettings({ patch: buildVerifyGatesPatch(settings, projectId, next) });
      return true;
    } catch (error) {
      onActionError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const approveProposal = (proposal: WireProposedVerifyGate) => {
    void saveGates(
      upsertApprovedGate(
        approved,
        toApprovedVerifyGate(proposal, proposal.definitionHash, nowIso()),
      ),
    );
  };

  const parsedDraft = draft === null ? null : parseDraft(draft);
  const draftDefinition = parsedDraft?.definition ?? null;
  const timeoutError = parsedDraft?.timeoutError ?? null;
  const maxFailuresError = parsedDraft?.maxFailuresError ?? null;
  const draftKey = draftDefinition === null ? null : JSON.stringify(draftDefinition);
  const currentDraftHash =
    draftKey !== null && draftHash !== null && draftHash.key === draftKey ? draftHash.hash : null;

  const openDraft = (next: GateDraft) => {
    setDraft(next);
    const { definition } = parseDraft(next);
    if (definition === null) {
      setDraftHash(null);
      return;
    }
    const key = JSON.stringify(definition);
    void computeVerifyGateHash(definition)
      .then((hash) => setDraftHash({ key, hash }))
      .catch(() => undefined);
  };

  const updateDraft = (patch: Partial<GateDraft>) => {
    if (draft !== null) openDraft({ ...draft, ...patch });
  };

  const handleSaveDraft = (event: FormEvent) => {
    event.preventDefault();
    if (draft === null || draftDefinition === null || currentDraftHash === null) return;
    void saveGates(
      upsertApprovedGate(
        approved,
        toApprovedVerifyGate(draftDefinition, currentDraftHash, nowIso()),
        draft.originalName ?? draftDefinition.name,
      ),
    ).then((ok) => {
      if (ok) setDraft(null);
    });
  };

  return (
    <section aria-label="Verification gates" className="space-y-2.5">
      <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
        Verification gates
      </h3>
      <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-2xs text-[var(--ink-muted)]">
            Agents can only run gates you approve. Approval pins the exact definition hash.
          </p>
          {projects.length > 1 ? (
            <select
              aria-label="Verification gate project"
              value={projectId}
              onChange={(event) => setChosenProjectId(event.target.value)}
              className="w-48 max-w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2 py-1 text-2xs text-[var(--ink-primary)]"
            >
              {projects.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.title}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <div className="space-y-1.5">
          <div className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Proposed in hobotnica.json ({proposals.length})
          </div>
          {proposals.length === 0 ? (
            <p className="text-2xs text-[var(--ink-muted)]">No gates proposed by this project.</p>
          ) : (
            <ul className="space-y-2">
              {proposals.map((proposal) => {
                const current = approved.find((gate) => gate.name === proposal.name);
                const liveStatus = resolveProposalApprovalStatus(
                  proposal,
                  current,
                  settings !== null,
                );
                const badge = STATUS_BADGES[liveStatus];
                const changes =
                  liveStatus === "differs" && current !== undefined
                    ? diffVerifyGateDefinitions(current, proposal)
                    : null;
                return (
                  <li
                    key={proposal.name}
                    data-proposed-gate={proposal.name}
                    className="space-y-1.5 rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-2">
                        <span className="font-medium text-[var(--ink-primary)]">
                          {proposal.name}
                        </span>
                        <span
                          className={`rounded-[var(--radius-chip)] px-1.5 py-0.5 text-2xs font-medium ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </span>
                      {liveStatus !== "matches" ? (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => approveProposal(proposal)}
                          className={BUTTON_CLASS}
                        >
                          {liveStatus === "differs" ? "Approve update" : "Approve"}
                        </button>
                      ) : null}
                    </div>
                    {changes !== null && current !== undefined ? (
                      <ul
                        aria-label={`Changes to ${proposal.name}`}
                        className="space-y-0.5 rounded-[var(--radius-control)] border border-[var(--status-failed)]/30 px-2 py-1 text-2xs"
                      >
                        {changes.map((change) => (
                          <li key={change.field} className="break-all font-mono">
                            {change.field}: <del>{change.approved}</del> {"->"}{" "}
                            <ins className="no-underline text-[var(--status-failed)]">
                              {change.proposed}
                            </ins>
                          </li>
                        ))}
                        <li className="break-all font-mono text-[var(--ink-muted)]">
                          approved hash {current.definitionHash}
                        </li>
                      </ul>
                    ) : null}
                    <GateDefinition gate={proposal} definitionHash={proposal.definitionHash} />
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="space-y-1.5 border-t border-[var(--hairline-subtle)] pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
              Approved gates ({approved.length})
            </span>
            {draft === null ? (
              <button type="button" onClick={() => openDraft(EMPTY_DRAFT)} className={BUTTON_CLASS}>
                Add local gate
              </button>
            ) : null}
          </div>
          {approved.length === 0 ? (
            <p className="text-2xs text-[var(--ink-muted)]">No approved gates.</p>
          ) : (
            <ul className="space-y-2">
              {approved.map((gate) => (
                <li
                  key={gate.name}
                  data-approved-gate={gate.name}
                  className="space-y-1.5 rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0">
                      <span className="font-medium text-[var(--ink-primary)]">{gate.name}</span>
                      <span className="ml-2 font-mono text-2xs text-[var(--ink-muted)]">
                        approved {gate.approvedAt}
                      </span>
                    </span>
                    <span className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          void saveGates(
                            upsertApprovedGate(approved, { ...gate, approvedAt: nowIso() }),
                          )
                        }
                        className={BUTTON_CLASS}
                      >
                        Reset failure counter
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => openDraft(draftFromGate(gate))}
                        className={BUTTON_CLASS}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        aria-label={`Remove ${gate.name}`}
                        onClick={() =>
                          void saveGates(approved.filter((entry) => entry.name !== gate.name))
                        }
                        className={`${BUTTON_CLASS} text-[var(--status-failed)]`}
                      >
                        Remove
                      </button>
                    </span>
                  </div>
                  <GateDefinition gate={gate} definitionHash={gate.definitionHash} />
                </li>
              ))}
            </ul>
          )}
        </div>

        {draft !== null ? (
          <form
            aria-label="Local verification gate"
            onSubmit={handleSaveDraft}
            className="space-y-2 border-t border-[var(--hairline-subtle)] pt-3 text-2xs"
          >
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1.5">
              <label htmlFor="verify-gate-name">Name</label>
              <input
                id="verify-gate-name"
                value={draft.name}
                onChange={(event) => updateDraft({ name: event.target.value })}
                className={INPUT_CLASS}
              />
              <label htmlFor="verify-gate-command">Command</label>
              <input
                id="verify-gate-command"
                value={draft.command}
                onChange={(event) => updateDraft({ command: event.target.value })}
                className={INPUT_CLASS}
              />
              <label htmlFor="verify-gate-cwd">Directory</label>
              <input
                id="verify-gate-cwd"
                value={draft.cwd}
                onChange={(event) => updateDraft({ cwd: event.target.value })}
                className={INPUT_CLASS}
              />
              <label htmlFor="verify-gate-timeout">Timeout (ms)</label>
              <input
                id="verify-gate-timeout"
                type="number"
                min={VERIFY_GATE_MIN_TIMEOUT_MS}
                max={VERIFY_GATE_MAX_TIMEOUT_MS}
                value={draft.timeoutMs}
                aria-invalid={timeoutError !== null || undefined}
                aria-describedby={timeoutError !== null ? "verify-gate-timeout-error" : undefined}
                onChange={(event) => updateDraft({ timeoutMs: event.target.value })}
                className={INPUT_CLASS}
              />
              {timeoutError !== null ? (
                <p
                  id="verify-gate-timeout-error"
                  role="alert"
                  className="col-start-2 text-2xs text-[var(--status-failed)]"
                >
                  {timeoutError}
                </p>
              ) : null}
              <label htmlFor="verify-gate-max-failures">Max consecutive failures</label>
              <input
                id="verify-gate-max-failures"
                type="number"
                min={VERIFY_GATE_MIN_MAX_CONSECUTIVE_FAILURES}
                max={VERIFY_GATE_MAX_CONSECUTIVE_FAILURES}
                value={draft.maxConsecutiveFailures}
                aria-invalid={maxFailuresError !== null || undefined}
                aria-describedby={
                  maxFailuresError !== null ? "verify-gate-max-failures-error" : undefined
                }
                onChange={(event) => updateDraft({ maxConsecutiveFailures: event.target.value })}
                className={INPUT_CLASS}
              />
              {maxFailuresError !== null ? (
                <p
                  id="verify-gate-max-failures-error"
                  role="alert"
                  className="col-start-2 text-2xs text-[var(--status-failed)]"
                >
                  {maxFailuresError}
                </p>
              ) : null}
              <label htmlFor="verify-gate-isolated">Isolated checkout</label>
              <input
                id="verify-gate-isolated"
                type="checkbox"
                checked={draft.isolatedCheckout}
                onChange={(event) => updateDraft({ isolatedCheckout: event.target.checked })}
                className="justify-self-start"
              />
              {(
                [
                  ["pr_create", "Require before PR creation"],
                  ["pr_merge", "Require before PR merge"],
                ] as const
              ).map(([policy, label]) => (
                <Fragment key={policy}>
                  <label htmlFor={`verify-gate-${policy}`}>{label}</label>
                  <input
                    id={`verify-gate-${policy}`}
                    type="checkbox"
                    checked={draft.requireBefore.includes(policy)}
                    onChange={(event) =>
                      updateDraft({
                        requireBefore: event.target.checked
                          ? [...draft.requireBefore, policy].sort()
                          : draft.requireBefore.filter((entry) => entry !== policy),
                      })
                    }
                    className="justify-self-start"
                  />
                </Fragment>
              ))}
              <label htmlFor="verify-gate-pre-pr">Auto-run required gates before PR actions</label>
              <input
                id="verify-gate-pre-pr"
                type="checkbox"
                checked={draft.autoRunOn.includes("pre_pr")}
                onChange={(event) =>
                  updateDraft({ autoRunOn: event.target.checked ? ["pre_pr"] : [] })
                }
                className="justify-self-start"
              />
            </div>
            <p className="break-all font-mono text-[var(--ink-muted)]">
              SHA-256:{" "}
              {draftDefinition === null
                ? "fix invalid fields"
                : (currentDraftHash ?? "computing...")}
            </p>
            <div className="flex justify-end gap-1.5">
              <button type="button" onClick={() => setDraft(null)} className={BUTTON_CLASS}>
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  saving ||
                  draftDefinition === null ||
                  currentDraftHash === null ||
                  draftDefinition.name.length === 0 ||
                  draftDefinition.command.trim().length === 0
                }
                className={BUTTON_CLASS}
              >
                Approve gate
              </button>
            </div>
          </form>
        ) : null}
      </div>
    </section>
  );
}
