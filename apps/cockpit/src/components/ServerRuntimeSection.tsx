import { useState, type ReactNode } from "react";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { hasStagedRelease, shortSha } from "./AppStatusBanner.tsx";

const BUTTON_CLASS =
  "cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-45";

function renderWithSlot(template: string, slot: ReactNode) {
  const [before, after = ""] = template.split("\0");
  return (
    <>
      {before}
      {slot}
      {after}
    </>
  );
}

export function ServerRuntimeSection({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("projects");
  const buildInfo = useCockpitStore((state) => state.serverConfig.config?.buildInfo);
  const draining = useCockpitStore(
    (state) => state.serverConfig.config?.drainState?.draining === true,
  );
  const [busy, setBusy] = useState(false);
  if (buildInfo === undefined) return null;
  const staged = hasStagedRelease(buildInfo);

  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    onActionError(null);
    void action()
      .catch((error: unknown) =>
        onActionError(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <section aria-label={t("Server runtime")} className="space-y-2.5">
      <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
        {t("Server runtime")}
      </h3>
      <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-2xs">
          <dt className="text-[var(--ink-muted)]">{t("Running build")}</dt>
          <dd className="break-all font-mono">
            {shortSha(buildInfo.commitSha)} · {buildInfo.artifactId}
          </dd>
          {staged ? (
            <>
              <dt className="text-[var(--ink-muted)]">{t("Staged build")}</dt>
              <dd className="break-all font-mono">
                {buildInfo.stagedCommitSha ? shortSha(buildInfo.stagedCommitSha) : t("unknown")}
                {buildInfo.stagedArtifactId ? ` · ${buildInfo.stagedArtifactId}` : ""}
              </dd>
            </>
          ) : null}
        </dl>
        {buildInfo.serviceManaged ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-2xs text-[var(--ink-muted)]">
              {staged
                ? t(
                    "Waits for active runs, commands and requests to finish, then restarts on the staged build.",
                  )
                : t("Waits for active runs, commands and requests to finish, then restarts.")}
            </span>
            {draining ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => run(() => useCockpitStore.getState().cancelDrain())}
                className={BUTTON_CLASS}
              >
                {t("Cancel drain")}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  run(() =>
                    useCockpitStore
                      .getState()
                      .requestDrainAndRestart(
                        staged && buildInfo.stagedCommitSha !== undefined
                          ? { stagedRelease: buildInfo.stagedCommitSha }
                          : {},
                      ),
                  )
                }
                className={BUTTON_CLASS}
              >
                {t("Drain & Restart when idle")}
              </button>
            )}
          </div>
        ) : (
          <p className="text-2xs text-[var(--ink-muted)]">
            {renderWithSlot(
              t(
                "This server is not managed by the systemd user service. Activate builds with {command} and restart it manually.",
                { command: "\0" },
              ),
              <code className="font-mono">hobotnica update activate</code>,
            )}
          </p>
        )}
      </div>
    </section>
  );
}
