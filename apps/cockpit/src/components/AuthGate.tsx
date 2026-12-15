import { Suspense, useEffect, type ReactNode } from "react";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { consumeLaunchFragment } from "../wire/httpClient.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";

const AuthTokenForm = retryableLazy(() =>
  import("./AuthTokenForm.tsx").then((mod) => ({ default: mod.AuthTokenForm })),
);

export interface AuthGateProps {
  readonly children: ReactNode;
}

export function AuthGate({ children }: AuthGateProps) {
  const t = useT("projects");
  const authStatus = useCockpitStore((state) => state.authStatus);
  const initialize = useCockpitStore((state) => state.initialize);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- listens for warm launches throughout auth bootstrap and sign-in
  useEffect(() => {
    const onHashChange = () => {
      const { nonce, threadId, pendingAttention } = consumeLaunchFragment();
      if (nonce !== null) return;
      if (threadId !== null) useCockpitStore.getState().openThreadLink(threadId);
      else if (pendingAttention) useCockpitStore.getState().openOldestAttention();
    };
    window.addEventListener("hashchange", onHashChange);
    void initialize().catch(() => undefined);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [initialize]);

  if (authStatus === "authenticated") {
    return <>{children}</>;
  }

  if (authStatus === "unknown") {
    const loopbackHostname =
      typeof window !== "undefined" && window.location?.hostname
        ? window.location.hostname
        : "localhost";
    return (
      <div className="h-full w-full overflow-x-hidden overflow-y-auto bg-[var(--surface-canvas)] px-6 text-[var(--ink-primary)]">
        <div className="flex min-h-full w-full items-center justify-center py-6">
          <div
            data-auth-gate="connecting"
            className="flex w-full max-w-sm flex-col items-center gap-3 rounded-[var(--radius-shell)] border border-[var(--syn-cyan-border)] bg-[var(--surface-panel)] px-6 py-7 text-center shadow-[var(--shadow-dialog)]"
          >
            <div className="flex w-full items-center justify-between border-b border-[var(--hairline-subtle)] pb-2 font-mono text-2xs tracking-wider uppercase">
              <span className="text-[var(--syn-cyan)]">{t("LOOPBACK AIRLOCK")}</span>
              <span className="tabular-nums text-[var(--ink-muted)]">{loopbackHostname}</span>
            </div>
            <img src="/favicon.svg" alt="" className="mt-1 h-11 w-11 rounded-[10px]" />
            <div className="space-y-1">
              <h1 className="cockpit-brand-wordmark text-base font-bold tracking-[-0.02em]">
                Хоботница
              </h1>
              <p className="text-xs text-[var(--ink-secondary)]">
                {t("Connecting to local orchestration server...")}
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <PanelErrorBoundary panelName={t("Authentication")} placement="main">
      <Suspense
        fallback={<div className="h-full w-full bg-[var(--surface-canvas)]" aria-busy="true" />}
      >
        <AuthTokenForm />
      </Suspense>
    </PanelErrorBoundary>
  );
}
