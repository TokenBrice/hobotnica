import { HudSelect } from "./HudSelect.tsx";
import type {
  WireProviderStatus,
  WireTeamRoster,
  WireTeamRosterSeat,
} from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, Plus, Trash2 } from "lucide-react";
import type { Ref } from "react";
import { getT, useLanguage, useT } from "../i18n/index.ts";
import { describeModelDisplay, localizeOptionLabel } from "../state/modelDisplay.ts";

import {
  genericRosterKeywords,
  MAX_ROSTER_SEATS,
  nextSeatId,
  parseRosterKeywords,
  reasoningDescriptorFor,
  rosterSeatCount,
  slugifyRosterId,
  validateRosterDraft,
  type RosterDraft,
} from "../state/teamRosters.ts";

const FIELD_CLASS =
  "min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none";
const LABEL_CLASS = "flex min-w-0 flex-col gap-1";
const LABEL_TEXT_CLASS = "text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]";

export function validateRosterEditor(draft: RosterDraft, others: ReadonlyArray<WireTeamRoster>) {
  const t = getT("preferences");
  const id = draft.id.trim();
  if (id && (id.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id))) {
    return t("Use up to 64 lowercase letters or digits with single hyphens between groups.");
  }
  if (draft.name.trim().length > 100) return t("Use up to 100 characters for the roster name.");
  return validateRosterDraft(draft, others);
}

interface RosterEditorProps {
  readonly disabled?: boolean;
  readonly draft: RosterDraft;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly error: string | null;
  readonly nameInputRef?: Ref<HTMLInputElement>;
  readonly onChange: (next: RosterDraft) => void;
}

export function RosterEditor({
  draft,
  disabled = false,
  providers,
  error,
  nameInputRef,
  onChange,
}: RosterEditorProps) {
  const t = useT("preferences");
  const tc = useT("composer");
  const language = useLanguage();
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
    <fieldset disabled={disabled} className="min-w-0 space-y-3 text-xs">
      <div className="flex flex-wrap gap-2">
        <label className={`${LABEL_CLASS} flex-1`}>
          <span className={LABEL_TEXT_CLASS}>{t("Name")}</span>
          <input
            ref={nameInputRef}
            aria-label={t("Roster name")}
            value={draft.name}
            onChange={(event) => {
              const name = event.target.value;
              onChange({
                ...draft,
                name,
                ...(draft.idTouched ? {} : { id: slugifyRosterId(name).replace(/-$/u, "") }),
              });
            }}
            className={FIELD_CLASS}
          />
        </label>
        <label className={`${LABEL_CLASS} flex-1`}>
          <span className={LABEL_TEXT_CLASS}>{t("ID")}</span>
          <input
            aria-label={t("Roster ID")}
            value={draft.id}
            onChange={(event) => onChange({ ...draft, id: event.target.value, idTouched: true })}
            className={`${FIELD_CLASS} font-mono`}
          />
        </label>
      </div>

      <label className={LABEL_CLASS}>
        <span className={LABEL_TEXT_CLASS}>{t("Keywords (comma separated)")}</span>
        <input
          aria-label={t("Roster keywords")}
          value={draft.keywordsText}
          placeholder={t("review council, security sweep")}
          onChange={(event) => onChange({ ...draft, keywordsText: event.target.value })}
          className={FIELD_CLASS}
        />
        {genericKeywords.length > 0 ? (
          <span role="note" className="text-2xs text-[var(--status-needs-you)]">
            {t("{keywords} may match ordinary messages. Prefer a phrase.", {
              keywords: genericKeywords.join(", "),
              count: genericKeywords.length,
            })}
          </span>
        ) : null}
      </label>

      <label className={`${LABEL_CLASS} w-24`}>
        <span className={LABEL_TEXT_CLASS}>{t("Max parallel")}</span>
        <input
          aria-label={t("Max parallel")}
          inputMode="numeric"
          value={draft.maxParallelText}
          placeholder={t("All")}
          onChange={(event) => onChange({ ...draft, maxParallelText: event.target.value })}
          className={FIELD_CLASS}
        />
      </label>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className={LABEL_TEXT_CLASS}>
            {t("Seats · {count}/{max}", { count: totalSeats, max: MAX_ROSTER_SEATS })}
          </span>
          <button
            type="button"
            disabled={totalSeats >= MAX_ROSTER_SEATS}
            onClick={() =>
              onChange({
                ...draft,
                seats: [...draft.seats, { id: nextSeatId(draft.seats), count: 1 }],
              })
            }
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            {t("Add seat")}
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
          const descriptorLabel = descriptor ? localizeOptionLabel(descriptor.label, tc) : "";
          const models = (provider?.models ?? []).map((entry) =>
            describeModelDisplay({ ...entry, name: entry.name || entry.slug }, language),
          );
          const modelShown = models.find((entry) => entry.slug === model);
          const effortChoice = descriptor?.options.find((choice) => choice.id === effort);
          const effortShown = effortChoice ? localizeOptionLabel(effortChoice.label, tc) : null;
          return (
            <div
              key={seat.id}
              data-roster-seat={seat.id}
              className="space-y-2 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5"
            >
              <div className="flex flex-wrap gap-2">
                <label className={`${LABEL_CLASS} flex-1`}>
                  <span className={LABEL_TEXT_CLASS}>{t("Provider")}</span>
                  <HudSelect
                    aria-label={t("Seat {index} provider", { index: index + 1 })}
                    value={providerId ?? ""}
                    onChange={(event) =>
                      updateTarget(
                        index,
                        seat,
                        event.target.value === "" ? {} : { providerInstanceId: event.target.value },
                      )
                    }
                    className="w-full"
                  >
                    <option value="">{t("Inherit")}</option>
                    {providerMissing ? (
                      <option value={providerId}>
                        {t("{id} (unavailable)", { id: providerId })}
                      </option>
                    ) : null}
                    {providers.map((entry) => (
                      <option key={entry.instanceId} value={entry.instanceId}>
                        {entry.displayName ?? entry.instanceId}
                      </option>
                    ))}
                  </HudSelect>
                </label>
                <label className={`${LABEL_CLASS} flex-1`}>
                  <span className={LABEL_TEXT_CLASS}>{t("Model")}</span>
                  <HudSelect
                    aria-label={t("Seat {index} model", { index: index + 1 })}
                    title={modelShown?.localized ? modelShown.original : undefined}
                    value={model ?? ""}
                    disabled={providerId === undefined}
                    onChange={(event) =>
                      updateTarget(index, seat, {
                        ...(providerId === undefined ? {} : { providerInstanceId: providerId }),
                        ...(event.target.value === "" ? {} : { model: event.target.value }),
                      })
                    }
                    className="w-full"
                  >
                    <option value="">{t("Provider default")}</option>
                    {model !== undefined && (provider === null || modelMissing) ? (
                      <option value={model}>
                        {modelMissing || providerMissing
                          ? t("{id} (unavailable)", { id: model })
                          : model}
                      </option>
                    ) : null}
                    {models.map((entry) => (
                      <option
                        key={entry.slug}
                        value={entry.slug}
                        title={entry.localized ? entry.original : undefined}
                      >
                        {entry.label}
                      </option>
                    ))}
                  </HudSelect>
                </label>
                {descriptor !== null ? (
                  <label className={`${LABEL_CLASS} flex-1`}>
                    <span className={LABEL_TEXT_CLASS}>{descriptorLabel}</span>
                    <HudSelect
                      aria-label={t("Seat {index} {option}", {
                        index: index + 1,
                        option: descriptorLabel,
                      })}
                      title={
                        effortChoice && effortShown !== effortChoice.label
                          ? effortChoice.label
                          : undefined
                      }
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
                      className="w-full"
                    >
                      <option value="">{t("Default")}</option>
                      {descriptor.options.map((choice) => {
                        const label = localizeOptionLabel(choice.label, tc);
                        return (
                          <option
                            key={choice.id}
                            value={choice.id}
                            title={label === choice.label ? undefined : choice.label}
                          >
                            {label}
                          </option>
                        );
                      })}
                    </HudSelect>
                  </label>
                ) : null}
                <label className={`${LABEL_CLASS} w-20`}>
                  <span className={LABEL_TEXT_CLASS}>{t("Count")}</span>
                  <input
                    aria-label={t("Seat {index} count", { index: index + 1 })}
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
              </div>

              {providerMissing || modelMissing ? (
                <div
                  role="note"
                  className="flex items-center gap-1.5 text-2xs text-[var(--status-needs-you)]"
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span>
                    {providerMissing
                      ? t("Provider {id} is not available right now.", { id: providerId })
                      : t("Model {model} is not in the {provider} catalog.", {
                          model: model ?? "",
                          provider: provider?.displayName ?? providerId ?? "",
                        })}
                  </span>
                </div>
              ) : null}

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={draft.seats.length <= 1}
                  aria-label={t("Remove seat {index}", { index: index + 1 })}
                  onClick={() =>
                    onChange({
                      ...draft,
                      seats: draft.seats.filter((_, seatIndex) => seatIndex !== index),
                    })
                  }
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--status-failed)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" />
                  {t("Remove seat")}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {error !== null ? (
        <div role="alert" className="text-2xs text-[var(--status-failed)]">
          {error}
        </div>
      ) : null}
    </fieldset>
  );
}
