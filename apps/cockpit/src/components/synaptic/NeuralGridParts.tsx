import type { WireProviderStatus, WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import type { QuotaMicroBarWindow } from "../../state/providerOptions.ts";
import { selectProviderQuotaWindows } from "../../state/providerOptions.ts";
import { DualTrackQuotaDial, type HudMeterTone } from "./SynapticMeters.tsx";
import {
  placeRoutes,
  ROUTE_ROW_UNITS,
  ROUTE_VIEW_WIDTH,
  settingsFailoverRank,
  tightestQuotaWindow,
} from "./gridWorkload.ts";

export type Tone = "ok" | "warn" | "fail" | "cyan" | "brand" | "neutral";
export type MeshHealth = "ok" | "auth" | "unavailable";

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

function meshHealthOf(provider: WireProviderStatus): MeshHealth {
  if (
    !provider.enabled ||
    provider.status === "disabled" ||
    !provider.installed ||
    provider.availability === "unavailable"
  ) {
    return "unavailable";
  }
  if (provider.auth.status === "unauthenticated") return "auth";
  return provider.status === "error" ? "unavailable" : "ok";
}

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
  /** Session (5h) window, else the first reported one; drives the dial's outer track. */
  readonly primary: QuotaMicroBarWindow | null;
  /** Weekly (7d) window when a separate one is reported; drives the inner track. */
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
): ReadonlyArray<MeshEntry> {
  const failoverChain = new Set(
    (settings?.quotaFailoverChain ?? []).map((selection) => selection.instanceId),
  );
  const chainRanks = settingsFailoverRank(settings);
  const healthOrder: Readonly<Record<MeshHealth, number>> = { ok: 0, auth: 1, unavailable: 2 };
  return providers
    .map((provider, index) => {
      const windows = selectProviderQuotaWindows(provider);
      return {
        provider,
        index,
        health: meshHealthOf(provider),
        quota: tightestQuotaWindow(windows),
        ...splitQuotaTracks(windows),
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

// Mirrors QuotaRoutingService: a 429 hands off only to a later quotaFailoverChain entry, and
// same-driver mode skips chain entries whose driver differs from the exhausted provider.
export function isFailoverLinked(
  from: MeshEntry,
  to: MeshEntry,
  mode: WireServerSettings["quotaFailoverMode"],
): boolean {
  return (
    mode !== "manual" &&
    from.health === "ok" &&
    to.health === "ok" &&
    from.chainRank !== null &&
    to.chainRank !== null &&
    to.chainRank > from.chainRank &&
    to.inFailoverChain &&
    (mode !== "same-driver" || from.provider.driver === to.provider.driver)
  );
}

export function QuotaDial({ entry }: { readonly entry: MeshEntry }) {
  const { quota, primary, secondary, health } = entry;
  const state =
    quota !== null ? "quota" : health === "ok" ? "ready" : health === "auth" ? "auth" : "off";
  // Same polarity and thresholds as the topbar chips: fuel left, amber once the tightest window warns.
  const dialTone: HudMeterTone =
    quota !== null
      ? quota.remainingPercent < 10
        ? "critical"
        : quota.isWarning
          ? "warn"
          : "default"
      : health === "auth"
        ? "warn"
        : health === "unavailable"
          ? "critical"
          : "default";
  const ringTone = dialTone === "critical" ? "fail" : dialTone === "warn" ? "warn" : undefined;
  const label =
    quota !== null
      ? `${Math.round(quota.remainingPercent)}% of ${quota.label} quota remaining`
      : `${HEALTH_PILL[health].label}, no quota window reported`;
  return (
    <span className="syn-mesh-dial" data-quota-ring={state} data-tone={ringTone} title={label}>
      <DualTrackQuotaDial
        primaryWindow={{
          percent: primary?.remainingPercent ?? null,
          label: `${primary?.shortLabel ?? "Quota"} left`,
        }}
        secondaryWindow={
          secondary === null
            ? null
            : { percent: secondary.remainingPercent, label: `${secondary.shortLabel} left` }
        }
        status={primary !== null ? `${primary.shortLabel} left` : state}
        tone={dialTone}
        size={64}
        ariaLabel={label}
      />
    </span>
  );
}

export interface GridRoute {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly count: number;
  readonly colorVar: string;
  readonly hot: boolean;
  /** Dashed routes are a plan; solid ones are observed. */
  readonly planned: boolean;
  readonly state?: "limited" | "paused" | "inferred" | undefined;
}

/**
 * Static luminous bundle between two aligned port columns. The viewbox scales with the row
 * count while strokes stay screen-sized, so CSS can change row height without re-measuring.
 */
export function GridRoutes({
  rows,
  routes,
  collapsed,
}: {
  readonly rows: number;
  readonly routes: ReadonlyArray<GridRoute>;
  readonly collapsed: boolean;
}) {
  const height = Math.max(1, rows) * ROUTE_ROW_UNITS;
  const visible = collapsed ? routes.filter((route) => route.hot) : routes;
  const placed = placeRoutes(visible);
  const byId = new Map(visible.map((route) => [route.id, route]));
  const ordered = placed.toSorted(
    (left, right) => Number(byId.get(left.id)?.hot) - Number(byId.get(right.id)?.hot),
  );
  return (
    <svg
      className="syn-grid-routes"
      viewBox={`0 0 ${ROUTE_VIEW_WIDTH} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      data-routes-collapsed={collapsed ? "" : undefined}
      style={{ "--grid-route-rows": Math.max(1, rows) } as CSSProperties}
    >
      {ordered.map((route) => {
        const meta = byId.get(route.id)!;
        const stroke = { stroke: meta.colorVar } as CSSProperties;
        return (
          <g
            key={route.id}
            className="syn-grid-route"
            data-route={route.id}
            data-hot={meta.hot ? "" : undefined}
            data-planned={meta.planned ? "" : undefined}
            data-state={meta.state}
            data-count={route.count}
          >
            {meta.hot ? (
              <>
                <path
                  d={route.d}
                  className="syn-grid-route-bloom"
                  style={stroke}
                  strokeWidth={route.width + 9}
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={route.d}
                  className="syn-grid-route-rail"
                  style={stroke}
                  transform="translate(0 -5)"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={route.d}
                  className="syn-grid-route-rail"
                  style={stroke}
                  transform="translate(0 5)"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            ) : null}
            <path
              d={route.d}
              className="syn-grid-route-core"
              style={stroke}
              strokeWidth={route.width}
              strokeDasharray={meta.planned ? "6 4" : undefined}
              vectorEffect="non-scaling-stroke"
            />
            {meta.hot ? (
              <path
                d={route.d}
                className="syn-grid-route-spark"
                strokeDasharray="9 130"
                strokeDashoffset="-44"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

/** Arrow keys move between ports of one column; Home and End jump to its ends. */
export function handlePortKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const column = event.currentTarget.closest("[data-port-column]");
  if (column === null) return;
  const ports = Array.from(column.querySelectorAll<HTMLElement>("[data-port]"));
  const index = ports.indexOf(event.currentTarget);
  const next =
    event.key === "Home"
      ? ports[0]
      : event.key === "End"
        ? ports.at(-1)
        : ports[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (next === undefined) return;
  event.preventDefault();
  next.focus();
}

export function openThread(threadId: string) {
  useCockpitStore.getState().selectThread(threadId);
}

export function QuotaScale({ window }: { readonly window: QuotaMicroBarWindow }) {
  const remaining = Math.round(window.remainingPercent);
  const tone = window.remainingPercent < 10 ? "fail" : window.isWarning ? "warn" : "ok";
  return (
    <div className="syn-grid-scale" data-quota-window={window.id} data-tone={tone}>
      <span>{window.label}</span>
      <span
        className="syn-grid-meter"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={remaining}
        aria-label={`${window.label} remaining`}
        style={{ "--grid-meter": `${remaining}%` } as CSSProperties}
      />
      <span className="tabular-nums">{remaining}% left</span>
      <span className="syn-grid-scale-reset">
        {window.resetCountdown === null
          ? "No reset reported"
          : `${window.shortLabel} resets in ${window.resetCountdown}`}
      </span>
    </div>
  );
}
