import { X } from "lucide-react";
import {
  Component,
  Fragment,
  createContext,
  createElement,
  lazy,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentType,
  type ContextType,
  type LazyExoticComponent,
  type ReactNode,
} from "react";

import { useT } from "../i18n/index.ts";
import { isUnclaimedEscape } from "../state/escapeLayers.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";

export const PanelErrorReloadContext = createContext<(() => void) | null>(null);
const RetryNonceContext = createContext(0);
let nextRetryGeneration = 1;
const CHUNK_LOAD_ERROR =
  /Failed to fetch dynamically imported module|Importing a module script failed|Unable to preload/i;

type LazyTarget = Parameters<typeof lazy>[0] extends () => Promise<{ default: infer C }>
  ? C
  : never;

export function retryableLazy<T extends LazyTarget>(
  loader: () => Promise<{ readonly default: T }>,
): ComponentType<ComponentProps<T>> {
  let cached: LazyExoticComponent<T> | null = null;
  let failed = false;
  let lastNonce = 0;

  return function RetryableLazy(props: ComponentProps<T>) {
    const nonce = useContext(RetryNonceContext);
    if (cached === null || (failed && nonce !== lastNonce)) {
      failed = false;
      lastNonce = nonce;
      cached = lazy(() =>
        loader().catch((err: unknown) => {
          failed = true;
          throw err;
        }),
      );
    }
    return createElement(cached, props);
  };
}

// React 19 can keep a Suspense fallback visible for 300 ms after an import resolves.
// Share one request across preloads and mounts, then publish the module directly.
export function mountLazy<T extends LazyTarget>(
  loader: () => Promise<{ readonly default: T }>,
  fallback: ReactNode | ((props: ComponentProps<T>) => ReactNode) = null,
) {
  type Result = { Component: T } | { error: unknown };
  let cached: ReturnType<typeof start> | undefined;

  function start() {
    let result: Result | undefined;
    const listeners = new Set<() => void>();
    function publish(next: Result) {
      result = next;
      for (const notify of listeners) notify();
      listeners.clear();
    }
    const ready = loader().then(
      (mod) => publish({ Component: mod.default }),
      (error: unknown) => {
        cached = undefined;
        publish({ error });
      },
    );
    return {
      ready,
      getSnapshot: () => result,
      subscribe(notify: () => void) {
        if (!result) listeners.add(notify);
        return () => listeners.delete(notify);
      },
    };
  }

  const read = (_nonce?: number) => (cached ??= start());
  function Panel(props: ComponentProps<T>) {
    const nonce = useContext(RetryNonceContext);
    // Keep a rejection visible to this boundary until Retry starts a fresh attempt.
    const attempt = useMemo(() => read(nonce), [nonce]);
    const result = useSyncExternalStore(attempt.subscribe, attempt.getSnapshot);
    if (!result) return typeof fallback === "function" ? fallback(props) : fallback;
    if ("error" in result) throw result.error;
    return createElement(result.Component, props);
  }

  return Object.assign(Panel, { preload: () => read().ready });
}

interface OverlayErrorShellProps {
  readonly panelName: string;
  readonly onDismiss?: (() => void) | undefined;
  readonly children: ReactNode;
}

function OverlayErrorShell({ panelName, onDismiss, children }: OverlayErrorShellProps) {
  const t = useT("projects");
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useRestoreFocus(true, dialogRef);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isUnclaimedEscape(event)) {
        if (onDismiss) {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        }
        return;
      }
      handleModalFocusTrap(event, dialogRef.current);
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onDismiss]);

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onDismiss?.();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("{panelName} error", { panelName })}
        tabIndex={-1}
        className="w-full max-w-md focus:outline-none"
      >
        {children}
      </div>
    </div>
  );
}

interface PanelErrorFallbackProps {
  readonly panelName: string;
  readonly errorMessage: string;
  readonly overlay?: boolean | undefined;
  readonly inline?: boolean | undefined;
  readonly placement?: "rail" | "left-rail" | "main" | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly onRetry: () => void;
  readonly onReloadApp: () => void;
}

function PanelErrorFallback({
  panelName,
  errorMessage,
  overlay,
  inline,
  placement,
  onDismiss,
  onRetry,
  onReloadApp,
}: PanelErrorFallbackProps) {
  const t = useT("projects");
  const wasUpdated = CHUNK_LOAD_ERROR.test(errorMessage);
  const retry = { label: t("Retry"), onClick: onRetry };
  const reload = { label: t("Reload app"), onClick: onReloadApp };
  const [primary, secondary] = wasUpdated ? [reload, retry] : [retry, reload];
  const cardRadius = inline
    ? "rounded-[var(--radius-card)]"
    : "rounded-[var(--radius-shell)] shadow-[var(--shadow-dialog)]";
  const card = (
    <div
      role="alert"
      className={`flex flex-col gap-2.5 border border-[var(--status-failed)]/35 bg-[var(--surface-panel)] p-3.5 text-xs text-[var(--ink-primary)] ${cardRadius}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="font-semibold text-[var(--status-failed)]">
            {wasUpdated ? t("Hobotnica was updated") : t("Panel failed to load")}
          </p>
          <p className="text-2xs break-words text-[var(--ink-secondary)]">
            {panelName}: {errorMessage || t("Unexpected error")}
          </p>
        </div>
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t("Close {panelName}", { panelName })}
            className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={primary.onClick}
          className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)]"
        >
          {primary.label}
        </button>
        <button
          type="button"
          onClick={secondary.onClick}
          className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1 text-2xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
        >
          {secondary.label}
        </button>
      </div>
    </div>
  );

  if (overlay) {
    return (
      <OverlayErrorShell panelName={panelName} onDismiss={onDismiss}>
        {card}
      </OverlayErrorShell>
    );
  }

  if (inline) {
    return <div className="w-full p-2">{card}</div>;
  }

  if (placement === "rail" || placement === "left-rail") {
    const border = placement === "left-rail" ? "border-r" : "border-l";
    return (
      <div
        className={`flex h-full min-h-0 items-start justify-center ${border} border-[var(--hairline-subtle)] bg-[var(--surface-rail)] p-3`}
      >
        <div className="w-full">{card}</div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 items-start justify-center bg-[var(--surface-canvas)] p-4">
      <div className="w-full max-w-lg">{card}</div>
    </div>
  );
}

export interface PanelErrorBoundaryProps {
  readonly panelName: string;
  readonly children: ReactNode;
  readonly overlay?: boolean;
  readonly inline?: boolean;
  readonly placement?: "rail" | "left-rail" | "main" | undefined;
  readonly resetKey?: string | number | null | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly onReloadApp?: (() => void) | undefined;
}

interface PanelErrorBoundaryState {
  readonly error: Error | null;
  readonly retryNonce: number;
  readonly prevResetKey: string | number | null | undefined;
}

export class PanelErrorBoundary extends Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  static override contextType = PanelErrorReloadContext;
  declare context: ContextType<typeof PanelErrorReloadContext>;

  override state: PanelErrorBoundaryState = {
    error: null,
    retryNonce: nextRetryGeneration++,
    prevResetKey: this.props.resetKey,
  };

  static getDerivedStateFromProps(
    props: PanelErrorBoundaryProps,
    state: PanelErrorBoundaryState,
  ): Partial<PanelErrorBoundaryState> | null {
    if (Object.is(props.resetKey, state.prevResetKey)) {
      return null;
    }
    return state.error !== null
      ? { error: null, retryNonce: nextRetryGeneration++, prevResetKey: props.resetKey }
      : { prevResetKey: props.resetKey };
  }

  static getDerivedStateFromError(error: unknown): Partial<PanelErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  private readonly handleRetry = () => {
    this.setState({ error: null, retryNonce: nextRetryGeneration++ });
  };

  private readonly handleReloadApp = () => {
    const reload = this.props.onReloadApp ?? this.context;
    if (reload) {
      reload();
      return;
    }
    globalThis.window?.location?.reload();
  };

  override render() {
    if (this.state.error !== null) {
      return (
        <PanelErrorFallback
          panelName={this.props.panelName}
          errorMessage={this.state.error.message}
          overlay={this.props.overlay}
          inline={this.props.inline}
          placement={this.props.placement}
          onDismiss={this.props.onDismiss}
          onRetry={this.handleRetry}
          onReloadApp={this.handleReloadApp}
        />
      );
    }

    return (
      <RetryNonceContext.Provider value={this.state.retryNonce}>
        <Fragment key={this.state.retryNonce}>{this.props.children}</Fragment>
      </RetryNonceContext.Provider>
    );
  }
}
