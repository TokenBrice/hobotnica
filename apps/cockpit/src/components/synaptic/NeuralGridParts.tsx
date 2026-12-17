import {
  formatDashboardMoney,
  formatQuotaWindowLabel,
  formatResetDuration,
} from "../../state/quotaDisplay.ts";
import type {
  WireProviderStatus,
  WireServerProviderDashboardBalance,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowUpRight } from "lucide-react";
import {
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import type { QuotaMicroBarWindow } from "../../state/providerOptions.ts";
import { formatResetCountdown } from "../../state/providerOptions.ts";
import type { FailoverHop, RoutingMatrix } from "./gridLayout.ts";
import {
  type QuotaFreshnessKind,
  type QuotaReadout,
  readQuota,
  settingsFailoverRank,
} from "./gridWorkload.ts";
import {
  evaluateWindowPace,
  isWindowLowAt,
  meshHealthOf,
  type CapacityTone,
  type MeshHealth,
} from "./providerCapacity.ts";

export type Tone = CapacityTone;
export type { MeshHealth };

export const HEALTH_PILL: Readonly<
  Record<MeshHealth, { readonly label: string; readonly tone: Tone }>
> = {
  ok: { label: "CLI OK", tone: "ok" },
  auth: { label: "Needs Auth", tone: "warn" },
  unavailable: { label: "Unavailable", tone: "fail" },
};

export const FAILOVER_MODE_LABEL: Readonly<
  Record<WireServerSettings["quotaFailoverMode"], string>
> = {
  manual: "Manual failover",
  "same-driver": "Same-driver failover",
  "cross-provider": "Cross-provider failover",
};

export const FAILOVER_MODE_SHORT: Readonly<
  Record<WireServerSettings["quotaFailoverMode"], string>
> = {
  manual: "Manual",
  "same-driver": "Same-driver",
  "cross-provider": "Cross-provider",
};

export function Pill({
  tone = "neutral",
  title,
  children,
}: {
  readonly tone?: Tone;
  readonly title?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span className="syn-grid-pill" data-tone={tone} title={title}>
      {children}
    </span>
  );
}

export interface MeshEntry {
  readonly provider: WireProviderStatus;
  readonly health: MeshHealth;
  readonly quota: QuotaMicroBarWindow | null;
  /** Session (5h) window, else the first reported one. */
  readonly primary: QuotaMicroBarWindow | null;
  /** Weekly (7d) window when a separate one is reported. */
  readonly secondary: QuotaMicroBarWindow | null;
  readonly chainRank: number | null;
  readonly inFailoverChain: boolean;
  readonly refreshError: string | null;
}

function splitQuotaTracks(windows: ReadonlyArray<QuotaMicroBarWindow>): {
  readonly primary: QuotaMicroBarWindow | null;
  readonly secondary: QuotaMicroBarWindow | null;
} {
  const primary = windows.find((window) => window.kind === "session") ?? windows[0] ?? null;
  const secondary =
    windows.find((window) => window.kind === "weekly" && window !== primary) ??
    windows.find((window) => window !== primary) ??
    null;
  return { primary, secondary };
}

/** Healthy first, then default and failover order, then reported order. */
export function buildMeshEntries(
  providers: ReadonlyArray<WireProviderStatus>,
  settings: WireServerSettings | null,
  modelRefreshErrors: Readonly<Record<string, string>>,
  now: number,
): ReadonlyArray<MeshEntry> {
  const failoverChain = new Set(
    (settings?.quotaFailoverChain ?? []).map((selection) => selection.instanceId),
  );
  const chainRanks = settingsFailoverRank(settings);
  const healthOrder: Readonly<Record<MeshHealth, number>> = { ok: 0, auth: 1, unavailable: 2 };
  return providers
    .map((provider, index) => {
      const quota = readQuota(provider, undefined, now);
      return {
        provider,
        index,
        health: meshHealthOf(provider),
        quota: quota.tightest,
        ...splitQuotaTracks(quota.dialWindows),
        chainRank: chainRanks.get(provider.instanceId) ?? null,
        inFailoverChain: failoverChain.has(provider.instanceId),
        refreshError: modelRefreshErrors[provider.instanceId] ?? provider.modelRefreshError ?? null,
      };
    })
    .sort(
      (a, b) =>
        healthOrder[a.health] - healthOrder[b.health] ||
        (a.chainRank ?? Number.MAX_SAFE_INTEGER) - (b.chainRank ?? Number.MAX_SAFE_INTEGER) ||
        a.index - b.index,
    )
    .map(({ index: _index, ...entry }) => entry);
}

const PORT_NEXT = new Set(["ArrowDown", "ArrowRight"]);
const PORT_PREVIOUS = new Set(["ArrowUp", "ArrowLeft"]);

/**
 * Resolves the rendered column count for a CSS grid container from live item geometry when laid
 * out, falling back to computed `grid-template-columns` and finally 1 column.
 */
function renderedGridColumns(grid: HTMLElement, items: ReadonlyArray<HTMLElement>): number {
  if (items.length >= 2) {
    const first = items[0]!.getBoundingClientRect();
    const second = items[1]!.getBoundingClientRect();
    if (first.width > 0 || second.width > 0 || first.height > 0 || second.height > 0) {
      let count = 1;
      for (let i = 1; i < items.length; i += 1) {
        const rect = items[i]!.getBoundingClientRect();
        if (Math.abs(rect.top - first.top) <= 4) count += 1;
        else break;
      }
      if (count > 1 || Math.abs(second.top - first.top) > 4) return count;
    }
  }
  const template = globalThis.getComputedStyle?.(grid).gridTemplateColumns?.trim() ?? "";
  if (template.length > 0 && template !== "none") {
    const repeatMatch = /^repeat\(\s*(\d+)\s*,/u.exec(template);
    if (repeatMatch !== null) return Math.max(1, Number(repeatMatch[1]));
    let depth = 0;
    let tracks = 0;
    let inToken = false;
    for (const ch of template) {
      if (ch === "(") depth += 1;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      const isSpace = /\s/u.test(ch);
      if (isSpace && depth === 0) {
        inToken = false;
      } else if (!isSpace && !inToken) {
        inToken = true;
        tracks += 1;
      }
    }
    if (tracks >= 1) return tracks;
  }
  return 1;
}

/**
 * Arrow keys walk ports in 2D order: in the multi-column provider matrix, Left/Right step by 1
 * card while Up/Down step by the rendered column count; vertical tables accept Up/Down by 1.
 * Home and End jump to the ends.
 */
export function handlePortKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
  const forward = PORT_NEXT.has(event.key);
  if (!forward && !PORT_PREVIOUS.has(event.key) && event.key !== "Home" && event.key !== "End") {
    return;
  }
  const column = event.currentTarget.closest<HTMLElement>("[data-port-column]");
  if (column === null) return;
  const isProvidersGrid = column.dataset.portColumn === "providers";
  const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  if (horizontal && !isProvidersGrid) return;
  const ports = Array.from(column.querySelectorAll<HTMLElement>("[data-port]"));
  const index = ports.indexOf(event.currentTarget);
  if (index < 0) return;
  const step = !horizontal && isProvidersGrid ? renderedGridColumns(column, ports) : 1;
  const next =
    event.key === "Home"
      ? ports[0]
      : event.key === "End"
        ? ports.at(-1)
        : ports[index + (forward ? step : -step)];
  if (next === undefined) return;
  event.preventDefault();
  next.focus();
}

/**
 * Keeps keyboard focus on a port if telemetry updates re-order or re-mount it. Focus only
 * follows when it fell to the page, never when the operator moved it elsewhere.
 */
export function usePortFocusKeeper() {
  const rootRef = useRef<HTMLDivElement>(null);
  const last = useRef<{ readonly element: HTMLElement; readonly key: string } | null>(null);
  const onFocus = (event: ReactFocusEvent<HTMLElement>) => {
    const key = event.target.dataset.portKey;
    last.current = key === undefined ? null : { element: event.target, key };
  };
  // WebKitGTK leaves focus on the body after a click elsewhere, so a stale port would be refocused
  // on the next re-order. Checked after the event: a detached port only lost focus due to unmount.
  const onBlur = (event: ReactFocusEvent<HTMLElement>) => {
    const element = event.target;
    queueMicrotask(() => {
      if (
        last.current?.element === element &&
        element.isConnected &&
        element.ownerDocument.activeElement !== element
      ) {
        last.current = null;
      }
    });
  };
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores DOM focus after a port re-orders in the provider capacity grid
  useLayoutEffect(() => {
    const remembered = last.current;
    if (remembered === null || remembered.element.isConnected) return;
    const doc = globalThis.document;
    const active = doc?.activeElement ?? null;
    const next = Array.from(
      rootRef.current?.querySelectorAll<HTMLElement>("[data-port-key]") ?? [],
    ).find((element) => element.dataset.portKey === remembered.key);
    if (next === undefined || (active !== null && active !== doc?.body)) {
      last.current = null;
      return;
    }
    next.focus({ preventScroll: true });
    last.current = { element: next, key: remembered.key };
  });
  return { rootRef, onFocus, onBlur };
}

export function openThread(threadId: string) {
  useCockpitStore.getState().selectThread(threadId);
}

/**
 * Compact 5H / 7D horizontal capacity bars with passive elapsed-time pace ticks and concise reset
 * timers. Secondary model-family pools render in the card footer and Inspector so cards stay even.
 */
export function CardQuotaBars({
  quota,
  colorVar,
  now,
}: {
  readonly quota: QuotaReadout;
  readonly colorVar: string;
  readonly now: number;
}) {
  const t = useT("grid");
  const { primary, secondary } = splitQuotaTracks(quota.dialWindows);
  const shown = [primary, secondary].filter(
    (entry): entry is QuotaMicroBarWindow => entry !== null,
  );

  return (
    <span className="syn-grid-card-bars" data-quota-row-scales="">
      {shown.map((window) => {
        const remaining = Math.round(window.remainingPercent);
        const exhausted = remaining <= 0;
        const pace = evaluateWindowPace(window, now);
        const isTightest = quota.tightest !== null && window.id === quota.tightest.id;
        const tone: "ok" | "warn" | "fail" = exhausted
          ? "fail"
          : window.remainingPercent < 10
            ? "fail"
            : isWindowLowAt(window, now)
              ? "warn"
              : "ok";
        const reset = formatResetCountdown(window.resetsAt ?? undefined, now);
        const shortLabel = formatQuotaWindowLabel(window.shortLabel, t);
        return (
          <span
            key={window.id}
            className="syn-grid-bar-row"
            data-quota-row-window={window.id}
            data-tightest={isTightest ? "" : undefined}
            data-exhausted={exhausted ? "" : undefined}
            data-tone={tone}
          >
            <span className="syn-grid-bar-label">{shortLabel}</span>
            <span
              className="syn-grid-bar-track"
              data-exhausted={exhausted ? "" : undefined}
              style={
                {
                  "--grid-meter": `${remaining}%`,
                  "--grid-bar-fill":
                    tone === "fail"
                      ? "var(--status-failed)"
                      : tone === "warn"
                        ? "var(--status-needs-you)"
                        : colorVar,
                } as CSSProperties
              }
              aria-hidden="true"
            >
              <span className="syn-grid-bar-fill" />
              {pace.paceTickPercent !== null && !exhausted ? (
                <span
                  className="syn-grid-pace-tick"
                  data-pace-tick={pace.paceTickPercent}
                  style={{ left: `${pace.paceTickPercent}%` }}
                />
              ) : null}
            </span>
            <span className="syn-grid-bar-pct tabular-nums">{remaining}%</span>
            <span className="syn-grid-bar-reset tabular-nums">
              {reset === null
                ? t("No reset reported")
                : reset === "now"
                  ? t("Resets now")
                  : formatResetDuration(reset, t)}
            </span>
          </span>
        );
      })}
    </span>
  );
}

/**
 * Diagonal hatched track for unknown, unsupported, unauthenticated, unavailable, or refresh-failed
 * providers so missing telemetry is never mistaken for 0% exhausted.
 */
export function UnknownQuotaTrack({
  state,
  stamp,
  detail,
}: {
  readonly state: string;
  readonly stamp: string;
  readonly detail: string | null;
}) {
  return (
    <span className="syn-grid-hatched-block" data-quota-caption="" data-quota-state={state}>
      <span className="syn-grid-hatched-track">
        <span className="syn-grid-hatched-stamp">{stamp}</span>
      </span>
      {detail !== null ? <span className="syn-grid-hatched-detail truncate">{detail}</span> : null}
    </span>
  );
}

/** Prepaid USD balance ledger readout for DeepSeek / balance accounts. */
export function RowBalanceReadout({
  account,
  freshness,
}: {
  readonly account: WireServerProviderDashboardBalance | undefined;
  readonly freshness: QuotaFreshnessKind;
}) {
  const t = useT("grid");
  if (account === undefined) {
    return <UnknownQuotaTrack state="unavailable" stamp={t("Balance unavailable")} detail={null} />;
  }
  const exhausted = account.balance <= 0;
  return (
    <span
      className="syn-grid-row-balance"
      data-balance-caption=""
      data-exhausted={exhausted ? "" : undefined}
      data-quota-stale={freshness !== "fresh" ? freshness : undefined}
    >
      <span className="syn-grid-row-balance-col">
        <span className="syn-grid-row-balance-main tabular-nums">
          {formatDashboardMoney(account.balance)}
        </span>
        <span className="syn-grid-row-balance-sub">{t("USD balance")}</span>
      </span>
      <span className="syn-grid-row-balance-col syn-grid-row-balance-right">
        <span className="syn-grid-row-balance-spend tabular-nums">
          {account.spentToday !== undefined
            ? t("~{spent} today", { spent: formatDashboardMoney(account.spentToday) })
            : account.topUp
              ? t("Top-up")
              : t("No daily reading")}
        </span>
      </span>
    </span>
  );
}

/**
 * Slim single-row HTTP 429 Failover Strip spanning the main board: shows ordered hops, spillover
 * arrows, active policy badge (never faux toggles), and a direct Configure link to Settings.
 */
export function FailoverChainPanel({
  hops,
  mode,
  selectedSourceKey,
  onSelectSource,
  onConfigure,
}: {
  readonly hops: ReadonlyArray<FailoverHop<MeshEntry>>;
  readonly mode: WireServerSettings["quotaFailoverMode"];
  readonly selectedSourceKey: string | null;
  readonly onSelectSource: (sourceKey: string) => void;
  readonly onConfigure?: ((trigger: HTMLElement) => void) | undefined;
}) {
  const t = useT("grid");
  return (
    <section
      className="syn-grid-failover-strip"
      aria-label={t("Failover chain")}
      data-failover-chain=""
      data-failover-mode={mode}
    >
      <div className="syn-grid-chain-lead">
        <h2 className="syn-grid-eyebrow syn-grid-chain-label">{t("429 Failover")}</h2>
        {hops.length === 0 ? (
          <span className="syn-grid-fine">{t("No failover chain configured.")}</span>
        ) : (
          <ol className="syn-grid-chain-track">
            {hops.map((hop, index) => {
              const prev = index > 0 ? hops[index - 1] : undefined;
              const linkedFromPrev = prev !== undefined && prev.linkedToNext;
              const spilloverFromPrev =
                prev !== undefined && prev.exhausted && prev.spilloverTargetRank === hop.rank;
              const tone = !hop.healthy
                ? hop.exhausted
                  ? "fail"
                  : "off"
                : hop.low
                  ? "warn"
                  : "ok";
              const pressed = selectedSourceKey === hop.sourceKey;
              const hopLabel =
                hop.showModel && hop.modelLabel !== null
                  ? `${hop.label} · ${hop.modelLabel}`
                  : hop.label;
              return (
                <li
                  key={hop.key}
                  className="syn-grid-chain-step"
                  data-chain-hop={hop.entry.provider.instanceId}
                  data-chain-model={hop.model ?? undefined}
                  data-chain-rank={hop.rank}
                  data-chain-step-offset={
                    hop.catchingFromRank !== null && hop.catchingFromRank < hop.rank
                      ? "down"
                      : undefined
                  }
                >
                  {prev !== undefined ? (
                    <span
                      className="syn-grid-hop-link"
                      data-chain-link=""
                      data-linked={linkedFromPrev ? "" : undefined}
                      data-spillover={spilloverFromPrev ? "" : undefined}
                      aria-hidden={!linkedFromPrev}
                    >
                      {spilloverFromPrev ? (
                        <span className="syn-grid-hop-handoff">{t("429 fallback")}</span>
                      ) : null}
                      <svg
                        className="syn-grid-hop-svg"
                        viewBox="0 0 28 14"
                        width={28}
                        height={14}
                        fill="none"
                        aria-hidden="true"
                      >
                        {spilloverFromPrev ? (
                          <path
                            d="M0 3 H10 V11 H24 M20 7 L25 11 L20 14"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="square"
                          />
                        ) : (
                          <path
                            d="M0 7 H24 M20 3 L25 7 L20 11"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeDasharray={linkedFromPrev ? undefined : "3 3"}
                            strokeLinecap="square"
                          />
                        )}
                      </svg>
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="syn-grid-hop-node"
                    data-tone={tone}
                    data-active={hop.activeInChain ? "" : undefined}
                    aria-pressed={pressed}
                    title={hop.modelLabel !== null ? `${hop.label} · ${hop.modelLabel}` : hop.label}
                    style={{ "--grid-port-color": hop.colorVar } as CSSProperties}
                    onClick={() => onSelectSource(hop.sourceKey)}
                  >
                    <span className="syn-grid-hop-rank tabular-nums">#{hop.rank}</span>
                    <span className="syn-grid-hop-name truncate">{hopLabel}</span>
                    <span className="syn-grid-hop-stat tabular-nums">
                      {hop.exhausted
                        ? "0%"
                        : hop.tightestPercent !== null
                          ? `${hop.tightestPercent}%`
                          : hop.isPrepaid
                            ? "USD"
                            : !hop.healthy
                              ? t("Off")
                              : "--"}
                    </span>
                    {hop.catchingFromRank !== null ? (
                      <span className="syn-grid-hop-badge" data-tone="cyan">
                        {t("Next on 429")}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      <div className="syn-grid-chain-controls">
        <span className="syn-grid-mode-badge" data-mode-badge={mode}>
          {t(FAILOVER_MODE_SHORT[mode])}
        </span>
        {onConfigure !== undefined ? (
          <button
            type="button"
            className="syn-grid-link-btn"
            data-failover-configure=""
            onClick={(event) => onConfigure(event.currentTarget)}
          >
            {t("Configure")}
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * Mission x Provider Routing Matrix: shows engaged provider columns by default to avoid empty dot
 * sprawl, with a one-click toggle to reveal idle providers.
 */
export function RoutingMatrixPanel({
  matrix,
  aggregated,
  scopeLabel,
  selectedConsumerId,
  selectedProjectId,
  selectedSourceKey,
  onSelectConsumer,
  onSelectProject,
  onSelectSource,
}: {
  readonly matrix: RoutingMatrix;
  readonly aggregated: boolean;
  readonly scopeLabel: string;
  readonly selectedConsumerId: string | null;
  readonly selectedProjectId: string | null;
  readonly selectedSourceKey: string | null;
  readonly onSelectConsumer: (threadId: string) => void;
  readonly onSelectProject: (projectKey: string) => void;
  readonly onSelectSource: (sourceKey: string) => void;
}) {
  const t = useT("grid");
  const [showIdleColumns, setShowIdleColumns] = useState(false);

  const engagedColumnIndices = matrix.columns.reduce<number[]>((indices, _col, index) => {
    if (matrix.rows.some((row) => (row.cells[index]?.total ?? 0) > 0)) {
      indices.push(index);
    }
    return indices;
  }, []);
  const idleColumnCount = matrix.columns.length - engagedColumnIndices.length;
  const visibleColumnIndices =
    showIdleColumns || engagedColumnIndices.length === 0
      ? matrix.columns.map((_, index) => index)
      : engagedColumnIndices;

  return (
    <section
      className="syn-grid-deck-card syn-grid-routing-card"
      aria-label={t("Live routing")}
      data-routing-matrix=""
    >
      <header className="syn-grid-deck-head">
        <h2 className="syn-grid-eyebrow">
          {t("Live routing")} ·{" "}
          <span className="syn-grid-heading-count tabular-nums">
            {aggregated
              ? t(matrix.rows.length === 1 ? "{count} active project" : "{count} active projects", {
                  count: matrix.rows.length,
                })
              : t(matrix.rows.length === 1 ? "{count} active mission" : "{count} active missions", {
                  count: matrix.rows.length,
                })}
          </span>
        </h2>
      </header>
      {matrix.rows.length === 0 ? (
        <div className="syn-grid-routing-empty" data-grid-idle="live">
          <div className="syn-grid-idle-title">
            {t("No live load in {scope}", { scope: scopeLabel })}
          </div>
          <p className="syn-grid-fine">
            {t("Active missions and provider seat allocations appear here once work starts.")}
          </p>
        </div>
      ) : (
        <>
          <div className="syn-grid-matrix-wrap">
            <table className="syn-grid-matrix-table">
              <thead>
                <tr>
                  <th scope="col" className="syn-grid-matrix-mission-col">
                    {aggregated ? t("Project") : t("Mission / Thread")}
                  </th>
                  {visibleColumnIndices.map((colIndex) => {
                    const { source, shortCode } = matrix.columns[colIndex]!;
                    return (
                      <th
                        key={source.key}
                        scope="col"
                        className="syn-grid-matrix-prov-col"
                        data-active-col={selectedSourceKey === source.key ? "" : undefined}
                      >
                        <button
                          type="button"
                          className="syn-grid-matrix-col-btn"
                          style={{ "--grid-port-color": source.colorVar } as CSSProperties}
                          title={source.label}
                          aria-label={source.label}
                          aria-pressed={selectedSourceKey === source.key}
                          onClick={() => onSelectSource(source.key)}
                        >
                          {shortCode}
                        </button>
                      </th>
                    );
                  })}
                  <th scope="col" className="syn-grid-matrix-total-col">
                    {t("Total")}
                  </th>
                </tr>
              </thead>
              <tbody data-port-column="dest">
                {matrix.rows.map((row) => {
                  const isConsumer = row.dest.kind === "consumer";
                  const selected = isConsumer
                    ? selectedConsumerId === row.dest.key
                    : selectedProjectId === row.dest.key;
                  const rowMatchesSelectedSource =
                    selectedSourceKey !== null &&
                    row.cells.some(
                      (cell) => cell.sourceKey === selectedSourceKey && cell.total > 0,
                    );
                  const selectRow = () =>
                    isConsumer ? onSelectConsumer(row.dest.key) : onSelectProject(row.dest.key);
                  return (
                    <tr
                      key={row.dest.key}
                      className="syn-grid-matrix-row"
                      data-lit={rowMatchesSelectedSource ? "" : undefined}
                      data-limited={row.limited ? "" : undefined}
                      data-selected={selected ? "" : undefined}
                    >
                      <td className="syn-grid-matrix-mission-cell">
                        <button
                          type="button"
                          className="syn-grid-matrix-mission-btn"
                          data-port=""
                          data-port-key={`${row.dest.kind}:${row.dest.key}`}
                          data-grid-consumer={isConsumer ? row.dest.key : undefined}
                          data-grid-project={!isConsumer ? row.dest.key : undefined}
                          data-limited={row.limited ? "" : undefined}
                          data-lit={rowMatchesSelectedSource ? "" : undefined}
                          aria-pressed={selected}
                          onClick={selectRow}
                          onKeyDown={handlePortKeyDown}
                        >
                          <span className="syn-grid-matrix-mission-title truncate">
                            {row.dest.title}
                          </span>
                          <span className="syn-grid-matrix-mission-sub truncate">
                            {row.dest.kind === "project"
                              ? t(
                                  row.dest.consumers.length === 1
                                    ? "{count} thread"
                                    : "{count} threads",
                                  { count: row.dest.consumers.length },
                                )
                              : row.dest.subtitle}
                            {row.pending > 0
                              ? ` · ${t("{count} pending", { count: row.pending })}`
                              : ""}
                          </span>
                        </button>
                      </td>
                      {visibleColumnIndices.map((colIndex) => {
                        const cell = row.cells[colIndex]!;
                        const col = matrix.columns[colIndex]!;
                        return (
                          <td
                            key={cell.sourceKey}
                            className="syn-grid-matrix-cell"
                            data-matrix-cell={`${row.dest.key}:${cell.sourceKey}`}
                            data-active-col={selectedSourceKey === cell.sourceKey ? "" : undefined}
                          >
                            {cell.total > 0 ? (
                              <button
                                type="button"
                                className="syn-grid-matrix-pip-btn"
                                style={
                                  { "--grid-port-color": col.source.colorVar } as CSSProperties
                                }
                                data-limited={cell.limited ? "" : undefined}
                                aria-label={t("{mission} on {provider}: {count}", {
                                  mission: row.dest.title,
                                  provider: col.source.label,
                                  count: cell.total,
                                })}
                                onClick={selectRow}
                              >
                                <span className="syn-grid-matrix-pip tabular-nums">
                                  {cell.total}
                                </span>
                                {cell.limited ? (
                                  <span className="syn-grid-matrix-429">429</span>
                                ) : null}
                              </button>
                            ) : (
                              <span className="syn-grid-matrix-dot" aria-hidden="true">
                                ·
                              </span>
                            )}
                          </td>
                        );
                      })}
                      <td className="syn-grid-matrix-total-cell tabular-nums">
                        {row.totalSeats > 0
                          ? t(row.totalSeats === 1 ? "{count} seat" : "{count} seats", {
                              count: row.totalSeats,
                            })
                          : row.totalRoots > 0
                            ? t(row.totalRoots === 1 ? "{count} root" : "{count} roots", {
                                count: row.totalRoots,
                              })
                            : t("Idle")}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {idleColumnCount > 0 ? (
            <div className="syn-grid-routing-foot">
              <button
                type="button"
                className="syn-grid-link-btn"
                data-routing-toggle-idle=""
                aria-expanded={showIdleColumns}
                onClick={() => setShowIdleColumns((shown) => !shown)}
              >
                {showIdleColumns
                  ? t("Hide idle providers")
                  : t(
                      idleColumnCount === 1 ? "+{count} idle provider" : "+{count} idle providers",
                      { count: idleColumnCount },
                    )}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

export function QuotaScale({
  window,
  now,
  tightest = false,
  applicable = true,
  showTightestBadge = false,
}: {
  readonly window: QuotaMicroBarWindow;
  readonly now: number;
  readonly tightest?: boolean;
  readonly applicable?: boolean;
  readonly showTightestBadge?: boolean;
}) {
  const t = useT("grid");
  const reset = formatResetCountdown(window.resetsAt ?? undefined, now);
  const remaining = Math.round(window.remainingPercent);
  const exhausted = remaining <= 0;
  const pace = evaluateWindowPace(window, now);
  const tone =
    exhausted || window.remainingPercent < 10 ? "fail" : isWindowLowAt(window, now) ? "warn" : "ok";
  const windowLabel = formatQuotaWindowLabel(window.label, t);
  const shortLabel = formatQuotaWindowLabel(window.shortLabel, t);
  return (
    <div
      className="syn-grid-scale"
      data-quota-window={window.id}
      data-tone={tone}
      data-tightest={tightest ? "" : undefined}
      data-exhausted={exhausted ? "" : undefined}
      data-applicable={applicable ? undefined : "false"}
    >
      <span className="syn-grid-scale-label">
        {windowLabel}
        {exhausted ? (
          <span className="syn-grid-flag" data-tone="fail">
            {t("exhausted")}
          </span>
        ) : !applicable ? (
          <span className="syn-grid-flag">{t("other family")}</span>
        ) : tightest && showTightestBadge ? (
          <span className="syn-grid-flag" data-tone="cyan">
            {t("tighter")}
          </span>
        ) : null}
      </span>
      <span
        className="syn-grid-meter"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={remaining}
        aria-label={t("{window} remaining", { window: windowLabel })}
        style={{ "--grid-meter": `${remaining}%` } as CSSProperties}
      >
        {pace.paceTickPercent !== null && !exhausted ? (
          <span
            className="syn-grid-pace-tick"
            data-pace-tick={pace.paceTickPercent}
            style={{ left: `${pace.paceTickPercent}%` }}
            aria-hidden="true"
          />
        ) : null}
      </span>
      <span className="tabular-nums">{t("{percent}% left", { percent: remaining })}</span>
      <span className="syn-grid-scale-reset">
        {reset === null
          ? t("No reset reported")
          : reset === "now"
            ? t("{window} resets in now", { window: shortLabel })
            : t("{window} resets in {time}", {
                window: shortLabel,
                time: formatResetDuration(reset, t),
              })}
      </span>
    </div>
  );
}
