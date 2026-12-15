import type { WireWsUnaryRpcMap } from "@hobotnica/contracts/cockpitWireTypes";
import { useEffect, useState } from "react";

import { useT } from "../i18n/index.ts";
import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useStoppedRun } from "../state/useStoppedRun.ts";
import { useSharedClock } from "../state/elapsedTimer.ts";
import { formatResetCountdown } from "../state/providerOptions.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";

type Offer = WireWsUnaryRpcMap["orchestration.getQuotaSwitchOffer"]["response"];
type OfferTarget = NonNullable<Offer>["targets"][number];
type QuotaConfidence = OfferTarget["quota"];

const ROUTE_GROUPS: ReadonlyArray<{ readonly quota: QuotaConfidence; readonly label: string }> = [
  { quota: "confirmed", label: "Confirmed" },
  { quota: "unknown", label: "Available fallbacks" },
];

const pill =
  "cursor-pointer rounded-full bg-[var(--surface-chip)] px-2 py-0.5 font-medium disabled:cursor-not-allowed disabled:opacity-50";

function ResetCountdown({ resetAt }: { readonly resetAt: string }) {
  const t = useT("approvals");
  const now = useSharedClock(true, 30_000);
  const countdown = formatResetCountdown(resetAt, now);
  return countdown === null ? null : (
    <span>{countdown === "now" ? t("Resets now") : t("Resets in {countdown}", { countdown })}</span>
  );
}

export function LimitedThreadStrip({
  threadId,
  resetAt,
}: {
  readonly threadId: string;
  readonly resetAt: string | null | undefined;
}) {
  const t = useT("approvals");
  const { resume, resuming } = useStoppedRun(threadId);
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const getOffer = useCockpitStore((state) => state.getQuotaSwitchOffer);
  const switchQuota = useCockpitStore((state) => state.switchQuotaAndContinue);
  const openSettings = useCockpitStore((state) => state.openSettingsModal);
  const [offer, setOffer] = useState<Offer>(null);
  const [refresh, setRefresh] = useState(0);
  const [submittingTarget, setSubmittingTarget] = useState<OfferTarget | null>(null);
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

  const labelFor = (selection: OfferTarget["selection"]) =>
    `${providers.find(({ instanceId }) => instanceId === selection.instanceId)?.displayName || selection.instanceId} · ${selection.model}`;

  const submit = async (target: OfferTarget) => {
    if (offer === null || submittingTarget !== null) return;
    setSubmittingTarget(target);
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
      setSubmittingTarget(null);
    }
  };

  return (
    <div
      aria-label={t("Thread quota limit")}
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--hairline-subtle)] px-3 py-1.5 text-2xs text-[var(--ink-secondary)]"
    >
      <span className="rounded-full bg-[var(--status-needs-you-surface)] px-2 py-0.5 font-medium text-[var(--status-needs-you)]">
        {t("Limited")}
      </span>
      {resetAt ? <ResetCountdown resetAt={resetAt} /> : null}
      {offer === null ? null : (
        <div className="hud-failover" data-failover-route="true">
          <span className="hud-failover-node" data-state="exhausted">
            <span className="hud-failover-key">{t("Exhausted")}</span>
            <span className="hud-failover-val">{labelFor(offer.sourceSelection)}</span>
          </span>
          {ROUTE_GROUPS.map(({ quota, label }) => {
            const targets = offer.targets.filter((target) => target.quota === quota);
            if (targets.length === 0) return null;
            return (
              <span key={quota} className="hud-failover-group" data-quota={quota}>
                <span className="hud-failover-arrow" aria-hidden="true">
                  ▸
                </span>
                <span className="hud-failover-key">{t(label)}</span>
                {targets.map((target) => (
                  <button
                    key={JSON.stringify(target.selection)}
                    type="button"
                    data-quota={quota}
                    className="hud-failover-switch"
                    disabled={submittingTarget !== null || resuming}
                    onClick={() => void submit(target)}
                  >
                    <span>
                      {submittingTarget === target
                        ? t("Switching…")
                        : t("Switch & Continue with {target}", {
                            target: labelFor(target.selection),
                          })}
                    </span>
                    {quota === "unknown" ? (
                      <span className="hud-failover-quota">{t("Quota unknown")}</span>
                    ) : null}
                  </button>
                ))}
              </span>
            );
          })}
        </div>
      )}
      {resume ? (
        <button
          type="button"
          className={pill}
          disabled={resuming || submittingTarget !== null}
          title={t("Continue the stopped run without adding a message")}
          onClick={resume}
        >
          {t("Resume")}
        </button>
      ) : null}
      <button type="button" className={pill} onClick={() => openSettings("providers")}>
        {t("Providers & Auth")}
      </button>
      {feedback === null && !loadError ? null : (
        <span role="status">{t(feedback ?? "Could not load switch options.")}</span>
      )}
    </div>
  );
}
