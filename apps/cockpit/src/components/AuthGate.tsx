import { Suspense, useEffect, type ReactNode } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";

const AuthTokenForm = retryableLazy(() =>
  import("./AuthTokenForm.tsx").then((mod) => ({ default: mod.AuthTokenForm })),
);

export interface AuthGateProps {
  readonly children: ReactNode;
}

export function AuthGate({ children }: AuthGateProps) {
  const authStatus = useCockpitStore((state) => state.authStatus);
  const initialize = useCockpitStore((state) => state.initialize);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bootstraps the local auth session and WS connection once on mount
  useEffect(() => {
    void initialize().catch(() => undefined);
  }, [initialize]);

  if (authStatus === "authenticated") {
    return <>{children}</>;
  }

  if (authStatus === "unknown") {
    return (
      <div className="flex h-full w-full items-center justify-center bg-[var(--surface-rail)] px-6 text-[var(--ink-primary)]">
        <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-md border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-6 py-8 text-center">
          <img src="/favicon.svg" alt="" className="h-9 w-9" />
          <div className="space-y-1">
            <h1 className="text-sm font-semibold tracking-tight text-[var(--ink-primary)]">
              Хоботница
            </h1>
            <p className="text-xs text-[var(--ink-secondary)]">
              Connecting to local orchestration server...
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <PanelErrorBoundary panelName="Authentication">
      <Suspense fallback={null}>
        <AuthTokenForm />
      </Suspense>
    </PanelErrorBoundary>
  );
}
