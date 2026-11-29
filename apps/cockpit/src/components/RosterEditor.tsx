import type { WireProviderStatus, WireTeamRosterSeat } from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, Plus, Trash2 } from "lucide-react";
import type { Ref } from "react";

import {
  genericRosterKeywords,
  MAX_ROSTER_SEATS,
  nextSeatId,
  parseRosterKeywords,
  reasoningDescriptorFor,
  rosterSeatCount,
  slugifyRosterId,
  type RosterDraft,
} from "../state/teamRosters.ts";

const FIELD_CLASS =
  "min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none";
const LABEL_CLASS = "flex min-w-0 flex-col gap-1";
const LABEL_TEXT_CLASS = "text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]";
const ROLE_SUGGESTIONS = ["reviewer", "implementer", "researcher", "tester", "planner", "critic"];

interface RosterEditorProps {
  readonly draft: RosterDraft;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly error: string | null;
  readonly nameInputRef?: Ref<HTMLInputElement>;
  readonly onChange: (next: RosterDraft) => void;
}

export function RosterEditor({
  draft,
  providers,
  error,
  nameInputRef,
  onChange,
}: RosterEditorProps) {
  const genericKeywords = genericRosterKeywords(parseRosterKeywords(draft.keywordsText));
  const totalSeats = rosterSeatCount(draft);

  const updateSeat = (index: number, patch: Partial<WireTeamRosterSeat>) => {
    onChange({
      ...draft,
      seats: draft.seats.map((seat, seatIndex) =>
        seatIndex === index ? { ...seat, ...patch } : seat,
      ),
    });
  };

  const updateTarget = (
    index: number,
    seat: WireTeamRosterSeat,
    target: NonNullable<WireTeamRosterSeat["target"]>,
  ) => {
    const { target: _previous, ...rest } = seat;
    onChange({
      ...draft,
      seats: draft.seats.map((entry, seatIndex) =>
        seatIndex === index ? (Object.keys(target).length > 0 ? { ...rest, target } : rest) : entry,
      ),
    });
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap gap-2">
        <label className={`${LABEL_CLASS} flex-1`}>
          <span className={LABEL_TEXT_CLASS}>Name</span>
          <input
            ref={nameInputRef}
            aria-label="Roster name"
            value={draft.name}
            onChange={(event) => {
              const name = event.target.value;
              onChange({
                ...draft,
                name,
                ...(draft.idTouched ? {} : { id: slugifyRosterId(name) }),
              });
            }}
            className={FIELD_CLASS}
          />
        </label>
        <label className={`${LABEL_CLASS} flex-1`}>
          <span className={LABEL_TEXT_CLASS}>ID</span>
          <input
            aria-label="Roster ID"
            value={draft.id}
            onChange={(event) => onChange({ ...draft, id: event.target.value, idTouched: true })}
            className={`${FIELD_CLASS} font-mono`}
          />
        </label>
      </div>

      <label className={LABEL_CLASS}>
        <span className={LABEL_TEXT_CLASS}>Keywords (comma separated)</span>
        <input
          aria-label="Roster keywords"
          value={draft.keywordsText}
          placeholder="review council, security sweep"
          onChange={(event) => onChange({ ...draft, keywordsText: event.target.value })}
          className={FIELD_CLASS}
        />
        {genericKeywords.length > 0 ? (
          <span role="note" className="text-2xs text-[var(--status-needs-you)]">
            {genericKeywords.join(", ")} may match ordinary messages. Prefer a phrase.
          </span>
        ) : null}
      </label>

      <label className={`${LABEL_CLASS} w-24`}>
        <span className={LABEL_TEXT_CLASS}>Max parallel</span>
        <input
          aria-label="Max parallel"
          inputMode="numeric"
          value={draft.maxParallelText}
          placeholder="All"
          onChange={(event) => onChange({ ...draft, maxParallelText: event.target.value })}
          className={FIELD_CLASS}
        />
      </label>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className={LABEL_TEXT_CLASS}>
            Seats · {totalSeats}/{MAX_ROSTER_SEATS}
          </span>
          <button
            type="button"
            disabled={totalSeats >= MAX_ROSTER_SEATS}
            onClick={() =>
              onChange({
                ...draft,
                seats: [...draft.seats, { id: nextSeatId(draft.seats), label: "", count: 1 }],
              })
            }
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            Add seat
          </button>
        </div>

        {draft.seats.map((seat, index) => {
          const providerId = seat.target?.providerInstanceId;
          const provider = providers.find((entry) => entry.instanceId === providerId) ?? null;
          const providerMissing = providerId !== undefined && provider === null;
          const model = seat.target?.model;
          const modelMissing =
            model !== undefined &&
            provider !== null &&
            !provider.models.some((entry) => entry.slug === model);
          const descriptor = reasoningDescriptorFor(provider, model);
          const effort = descriptor
            ? seat.target?.options?.find((option) => option.id === descriptor.id)?.value
            : undefined;
          const seatName = seat.label.trim() || `seat ${index + 1}`;
          return (
            <div
              key={seat.id}
              data-roster-seat={seat.id}
              className="space-y-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5"
            >
              <div className="flex flex-wrap gap-2">
                <label className={`${LABEL_CLASS} flex-1`}>
                  <span className={LABEL_TEXT_CLASS}>Role</span>
                  <input
                    aria-label={`Seat ${index + 1} role`}
                    list="roster-role-suggestions"
                    value={seat.label}
                    onChange={(event) => updateSeat(index, { label: event.target.value })}
                    className={FIELD_CLASS}
                  />
                </label>
                <label className={`${LABEL_CLASS} w-20`}>
                  <span className={LABEL_TEXT_CLASS}>Count</span>
                  <input
                    aria-label={`Seat ${index + 1} count`}
                    type="number"
                    min={1}
                    max={MAX_ROSTER_SEATS}
                    value={seat.count ?? 1}
                    onChange={(event) =>
                      updateSeat(index, {
                        count: event.target.value === "" ? 0 : Number(event.target.value),
                      })
                    }
                    className={FIELD_CLASS}
                  />
                </label>
                <label className={`${LABEL_CLASS} flex-1`}>
                  <span className={LABEL_TEXT_CLASS}>Isolation</span>
                  <select
                    aria-label={`Seat ${index + 1} isolation`}
                    value={seat.isolation ?? "shared"}
                    onChange={(event) =>
                      updateSeat(index, {
                        isolation: event.target.value === "worktree" ? "worktree" : "shared",
                      })
                    }
                    className={FIELD_CLASS}
                  >
                    <option value="shared">Shared workspace</option>
                    <option value="worktree">Own worktree</option>
                  </select>
                </label>
              </div>

              <div className="flex flex-wrap gap-2">
                <label className={`${LABEL_CLASS} flex-1`}>
                  <span className={LABEL_TEXT_CLASS}>Provider</span>
                  <select
                    aria-label={`Seat ${index + 1} provider`}
                    value={providerId ?? ""}
                    onChange={(event) =>
                      updateTarget(
                        index,
                        seat,
                        event.target.value === "" ? {} : { providerInstanceId: event.target.value },
                      )
                    }
                    className={FIELD_CLASS}
                  >
                    <option value="">Inherit</option>
                    {providerMissing ? (
                      <option value={providerId}>{providerId} (unavailable)</option>
                    ) : null}
                    {providers.map((entry) => (
                      <option key={entry.instanceId} value={entry.instanceId}>
                        {entry.displayName ?? entry.instanceId}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={`${LABEL_CLASS} flex-1`}>
                  <span className={LABEL_TEXT_CLASS}>Model</span>
                  <select
                    aria-label={`Seat ${index + 1} model`}
                    value={model ?? ""}
                    disabled={providerId === undefined}
                    onChange={(event) =>
                      updateTarget(index, seat, {
                        ...(providerId === undefined ? {} : { providerInstanceId: providerId }),
                        ...(event.target.value === "" ? {} : { model: event.target.value }),
                      })
                    }
                    className={`${FIELD_CLASS} disabled:opacity-50`}
                  >
                    <option value="">Provider default</option>
                    {model !== undefined && (provider === null || modelMissing) ? (
                      <option value={model}>
                        {model}
                        {modelMissing || providerMissing ? " (unavailable)" : ""}
                      </option>
                    ) : null}
                    {(provider?.models ?? []).map((entry) => (
                      <option key={entry.slug} value={entry.slug}>
                        {entry.name}
                      </option>
                    ))}
                  </select>
                </label>
                {descriptor !== null ? (
                  <label className={`${LABEL_CLASS} flex-1`}>
                    <span className={LABEL_TEXT_CLASS}>{descriptor.label}</span>
                    <select
                      aria-label={`Seat ${index + 1} ${descriptor.label}`}
                      value={typeof effort === "string" ? effort : ""}
                      onChange={(event) => {
                        const others = (seat.target?.options ?? []).filter(
                          (option) => option.id !== descriptor.id,
                        );
                        const options =
                          event.target.value === ""
                            ? others
                            : [...others, { id: descriptor.id, value: event.target.value }];
                        const { options: _previous, ...target } = seat.target ?? {};
                        updateTarget(
                          index,
                          seat,
                          options.length > 0 ? { ...target, options } : target,
                        );
                      }}
                      className={FIELD_CLASS}
                    >
                      <option value="">Default</option>
                      {descriptor.options.map((choice) => (
                        <option key={choice.id} value={choice.id}>
                          {choice.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </div>

              {providerMissing || modelMissing ? (
                <div
                  role="note"
                  className="flex items-center gap-1.5 text-2xs text-[var(--status-needs-you)]"
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span>
                    {providerMissing
                      ? `Provider ${providerId} is not available right now.`
                      : `Model ${model} is not in the ${provider?.displayName ?? providerId} catalog.`}
                  </span>
                </div>
              ) : null}

              <label className={LABEL_CLASS}>
                <span className={LABEL_TEXT_CLASS}>Brief template (optional)</span>
                <textarea
                  aria-label={`Seat ${index + 1} brief template`}
                  value={seat.briefTemplate ?? ""}
                  rows={2}
                  onChange={(event) => updateSeat(index, { briefTemplate: event.target.value })}
                  className={`${FIELD_CLASS} resize-none overflow-x-hidden`}
                />
              </label>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={draft.seats.length <= 1}
                  aria-label={`Remove ${seatName}`}
                  onClick={() =>
                    onChange({
                      ...draft,
                      seats: draft.seats.filter((_, seatIndex) => seatIndex !== index),
                    })
                  }
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--status-failed)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" />
                  Remove seat
                </button>
              </div>
            </div>
          );
        })}
        <datalist id="roster-role-suggestions">
          {ROLE_SUGGESTIONS.map((role) => (
            <option key={role} value={role} />
          ))}
        </datalist>
      </div>

      {error !== null ? (
        <div role="alert" className="text-2xs text-[var(--status-failed)]">
          {error}
        </div>
      ) : null}
    </div>
  );
}
