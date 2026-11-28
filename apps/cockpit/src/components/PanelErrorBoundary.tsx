import { X } from "lucide-react";
import {
  Component,
  Fragment,
  createContext,
  createElement,
  lazy,
  useContext,
  type ComponentProps,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from "react";

const RetryNonceContext = createContext(0);
let nextRetryGeneration = 1;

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

export interface PanelErrorBoundaryProps {
  readonly panelName: string;
  readonly children: ReactNode;
  readonly overlay?: boolean;
  readonly inline?: boolean;
  readonly onDismiss?: (() => void) | undefined;
}

interface PanelErrorBoundaryState {
  readonly error: Error | null;
  readonly retryNonce: number;
}

export class PanelErrorBoundary extends Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  override state: PanelErrorBoundaryState = { error: null, retryNonce: nextRetryGeneration++ };

  static getDerivedStateFromError(error: unknown): Partial<PanelErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  private readonly handleRetry = () => {
    this.setState({ error: null, retryNonce: nextRetryGeneration++ });
  };

  private readonly handleReloadApp = () => {
    globalThis.window?.location?.reload();
  };

  override render() {
    if (this.state.error !== null) {
      const card = (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-md border border-[var(--status-failed)]/45 bg-[var(--surface-panel)] p-3 text-xs text-[var(--ink-primary)]"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-0.5">
              <p className="font-semibold text-[var(--status-failed)]">Panel failed to load</p>
              <p className="text-[11px] text-[var(--ink-secondary)]">
                {this.props.panelName}: {this.state.error.message || "Unexpected error"}
              </p>
            </div>
            {this.props.onDismiss ? (
              <button
                type="button"
                onClick={this.props.onDismiss}
                aria-label={`Close ${this.props.panelName}`}
                className="cursor-pointer rounded-xs p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={this.handleRetry}
              className="cursor-pointer rounded-xs border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={this.handleReloadApp}
              className="cursor-pointer rounded-xs border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
            >
              Reload app
            </button>
          </div>
        </div>
      );

      if (this.props.overlay) {
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
            <div className="w-full max-w-md">{card}</div>
          </div>
        );
      }

      if (this.props.inline) {
        return <div className="w-full p-2">{card}</div>;
      }

      return (
        <div className="flex h-full min-h-0 items-start justify-center border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)] p-3">
          <div className="w-full">{card}</div>
        </div>
      );
    }

    return (
      <RetryNonceContext.Provider value={this.state.retryNonce}>
        <Fragment key={this.state.retryNonce}>{this.props.children}</Fragment>
      </RetryNonceContext.Provider>
    );
  }
}
