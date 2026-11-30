import type { WireWsUnaryRpcMap } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useState } from "react";

import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { formatResetCountdown } from "../state/providerOptions.ts";

type Offer = WireWsUnaryRpcMap["orchestration.getQuotaSwitchOffer"]["response"];

const pill =
  "cursor-pointer rounded-full bg-[var(--surface-chip)] px-2 py-0.5 font-medium disabled:cursor-not-allowed disabled:opacity-50";

function ResetCountdown({ resetAt }: { readonly resetAt: string }) {
  const [now, setNow] = useState(Date.now);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- ticks the visible reset countdown against the clock
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const countdown = formatResetCountdown(resetAt, now);
  return countdown === null ? null : (
    <span>Resets {countdown === "now" ? "now" : `in ${countdown}`}</span>
  );
}

export function LimitedThreadStrip({
  threadId,
  resetAt,
}: {
  readonly threadId: string;
  readonly resetAt: string | null | undefined;
}) {
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const getOffer = useCockpitStore((state) => state.getQuotaSwitchOffer);
  const switchQuota = useCockpitStore((state) => state.switchQuotaAndContinue);
  const openSettings = useCockpitStore((state) => state.openSettingsModal);
  const [offer, setOffer] = useState<Offer>(null);
  const [targetIndex, setTargetIndex] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fetches the server offer as quota snapshots change
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => getOffer(threadId))
      .then(
        (next) => {
          if (cancelled) return;
          setOffer(next);
          setLoadError(false);
          setTargetIndex(0);
        },
        () => {
          if (cancelled) return;
          setOffer(null);
          setLoadError(true);
        },
      );
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- provider snapshots, settings and a stale command invalidate the server offer
  }, [getOffer, threadId, providers, settings, refresh]);

  const target = offer?.targets[targetIndex];
  const labelFor = (selection: NonNullable<typeof target>["selection"]) =>
    `${providers.find(({ instanceId }) => instanceId === selection.instanceId)?.displayName || selection.instanceId} · ${selection.model}`;

  const submit = async () => {
    if (offer === null || target === undefined || submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const result = await switchQuota({
        threadId,
        expectedRunId: offer.expectedRunId,
        target: target.selection,
        commandId: newClientId("quota-switch"),
      });
      setOffer(null);
      if (result.status === "stale-offer") {
        setFeedback("Switch options changed. Review the latest options.");
        setRefresh((value) => value + 1);
      }
    } catch {
      setFeedback("Could not switch providers. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      aria-label="Thread quota limit"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--hairline-subtle)] px-3 py-1.5 text-2xs text-[var(--ink-secondary)]"
    >
      <span className="rounded-full bg-[var(--status-needs-you-surface)] px-2 py-0.5 font-medium text-[var(--status-needs-you)]">
        Limited
      </span>
      {resetAt ? <ResetCountdown resetAt={resetAt} /> : null}
      {offer !== null && offer.targets.length > 1 ? (
        <select
          aria-label="Quota switch target"
          className="min-w-0 max-w-full"
          value={targetIndex}
          onChange={(event) => setTargetIndex(Number(event.currentTarget.value))}
        >
          {offer.targets.map(({ selection, quota }, index) => (
            <option key={JSON.stringify(selection)} value={index}>
              {labelFor(selection)}
              {quota === "unknown" ? " (quota unknown)" : ""}
            </option>
          ))}
        </select>
      ) : null}
      {target === undefined ? null : (
        <button
          type="button"
          className={`${pill} max-w-full break-words`}
          disabled={submitting}
          onClick={() => void submit()}
        >
          {submitting ? "Switching…" : `Switch & Continue with ${labelFor(target.selection)}`}
        </button>
      )}
      {target?.quota === "unknown" && offer?.targets.length === 1 ? (
        <span>Quota unknown</span>
      ) : null}
      <button type="button" className={pill} onClick={() => openSettings("providers")}>
        Providers &amp; Auth
      </button>
      {feedback === null && !loadError ? null : (
        <span role="status">{feedback ?? "Could not load switch options."}</span>
      )}
    </div>
  );
}
