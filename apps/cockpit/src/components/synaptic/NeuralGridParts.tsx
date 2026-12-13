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
import {
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from "react";

import { useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import type { QuotaMicroBarWindow } from "../../state/providerOptions.ts";
import { formatResetCountdown } from "../../state/providerOptions.ts";
import { DualTrackQuotaDial, type HudMeterTone } from "./SynapticMeters.tsx";
import {
  formatAge,
  placeRoutes,
  type QuotaFreshnessKind,
  ROUTE_ROW_UNITS,
  ROUTE_VIEW_WIDTH,
  settingsFailoverRank,
  readQuota,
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
      const quota = readQuota(provider);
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
  const t = useT("grid");
  const { health } = entry;
  const { quota, primary, secondary } =
    health === "ok" ? entry : { quota: null, primary: null, secondary: null };
  const state =
    quota !== null ? "quota" : health === "ok" ? "ready" : health === "auth" ? "auth" : "off";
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
      ? t("{percent}% of {window} quota remaining", {
          percent: Math.round(quota.remainingPercent),
          window: formatQuotaWindowLabel(quota.label, t),
        })
      : health !== "ok"
        ? t(HEALTH_PILL[health].label)
        : t("{status}, no quota window reported", { status: t(HEALTH_PILL[health].label) });
  const primaryShort = primary !== null ? formatQuotaWindowLabel(primary.shortLabel, t) : null;
  const secondaryShort =
    secondary !== null ? formatQuotaWindowLabel(secondary.shortLabel, t) : null;
  const dialStatus =
    primaryShort !== null ? t("{window} left", { window: primaryShort }) : t(state);
  const exhausted = quota !== null && quota.remainingPercent <= 0;
  return (
    <span
      className="syn-mesh-dial"
      data-quota-ring={state}
      data-tone={ringTone}
      data-exhausted={exhausted ? "" : undefined}
      title={label}
    >
      <DualTrackQuotaDial
        primaryWindow={{
          percent: primary?.remainingPercent ?? null,
          label: t("{window} left", { window: primaryShort ?? t("Quota") }),
        }}
        secondaryWindow={
          secondary === null
            ? null
            : {
                percent: secondary.remainingPercent,
                label: t("{window} left", { window: secondaryShort ?? "" }),
              }
        }
        status={dialStatus}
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

const PLUG_UNITS = 12;

/**
 * Static luminous bundle between two aligned port columns. The viewbox scales with the row
 * count while strokes stay screen-sized, so CSS can change row height without re-measuring.
 * Each cable stacks a sheath, a core and a filament, with plugs seated in the port sockets;
 * dense views keep unselected cables as faint ghosts so no relationship disappears.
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
  const placed = placeRoutes(routes);
  const byId = new Map(routes.map((route) => [route.id, route]));
  const layer = (route: GridRoute) => (route.hot ? 2 : collapsed ? 0 : 1);
  const ordered = placed.toSorted(
    (left, right) => layer(byId.get(left.id)!) - layer(byId.get(right.id)!),
  );
  const w = ROUTE_VIEW_WIDTH;
  return (
    <svg
      className="syn-grid-routes"
      viewBox={`0 0 ${w} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      data-routes-collapsed={collapsed ? "" : undefined}
      style={{ "--grid-route-rows": Math.max(1, rows) } as CSSProperties}
    >
      {ordered.map((route) => {
        const meta = byId.get(route.id)!;
        const ghost = collapsed && !meta.hot;
        const dash = meta.planned
          ? "6 4"
          : meta.state === "paused"
            ? "3 5"
            : meta.state === "inferred"
              ? "2 4"
              : undefined;
        return (
          <g
            key={route.id}
            className="syn-grid-route"
            data-route={route.id}
            data-hot={meta.hot ? "" : undefined}
            data-planned={meta.planned ? "" : undefined}
            data-ghost={ghost ? "" : undefined}
            data-state={meta.state}
            data-count={route.count}
            style={{ "--grid-route-color": meta.colorVar } as CSSProperties}
          >
            {ghost ? (
              <path
                d={route.d}
                className="syn-grid-route-ghost"
                vectorEffect="non-scaling-stroke"
              />
            ) : (
              <>
                <path
                  d={route.d}
                  className="syn-grid-route-sheath"
                  strokeWidth={route.width + (meta.hot ? 14 : 7)}
                  vectorEffect="non-scaling-stroke"
                />
                {meta.hot ? (
                  <>
                    <path
                      d={route.d}
                      className="syn-grid-route-bloom"
                      strokeWidth={route.width + 5}
                      vectorEffect="non-scaling-stroke"
                    />
                    <path
                      d={route.d}
                      className="syn-grid-route-rail"
                      transform="translate(0 -5)"
                      vectorEffect="non-scaling-stroke"
                    />
                    <path
                      d={route.d}
                      className="syn-grid-route-rail"
                      transform="translate(0 5)"
                      vectorEffect="non-scaling-stroke"
                    />
                  </>
                ) : null}
                <path
                  d={route.d}
                  className="syn-grid-route-core"
                  strokeWidth={route.width}
                  strokeDasharray={dash}
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={route.d}
                  className="syn-grid-route-filament"
                  strokeDasharray={dash}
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
                <path
                  d={`M0 ${route.y}H${PLUG_UNITS}M${w - PLUG_UNITS} ${route.z}H${w}`}
                  className="syn-grid-route-plug"
                  strokeWidth={route.width + 3}
                  vectorEffect="non-scaling-stroke"
                />
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}

const PORT_NEXT = new Set(["ArrowDown", "ArrowRight"]);
const PORT_PREVIOUS = new Set(["ArrowUp", "ArrowLeft"]);

/**
 * Arrow keys walk the ports of one column in order; the wrapping standby rack also takes Left and
 * Right. Home and End jump to the ends.
 */
export function handlePortKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
  const forward = PORT_NEXT.has(event.key);
  if (!forward && !PORT_PREVIOUS.has(event.key) && event.key !== "Home" && event.key !== "End") {
    return;
  }
  const column = event.currentTarget.closest<HTMLElement>("[data-port-column]");
  if (column === null) return;
  const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  if (horizontal && column.dataset.portColumn !== "standby") return;
  const ports = Array.from(column.querySelectorAll<HTMLElement>("[data-port]"));
  const index = ports.indexOf(event.currentTarget);
  const next =
    event.key === "Home"
      ? ports[0]
      : event.key === "End"
        ? ports.at(-1)
        : ports[index + (forward ? 1 : -1)];
  if (next === undefined) return;
  event.preventDefault();
  next.focus();
}

/**
 * Keeps keyboard focus on a port that telemetry re-parented, for example a provider promoted from
 * the standby rack to a routed row. Focus only follows when it fell to the page, never when the
 * operator moved it elsewhere.
 */
export function usePortFocusKeeper() {
  const rootRef = useRef<HTMLDivElement>(null);
  const last = useRef<{ readonly element: HTMLElement; readonly key: string } | null>(null);
  const onFocus = (event: ReactFocusEvent<HTMLElement>) => {
    const key = event.target.dataset.portKey;
    last.current = key === undefined ? null : { element: event.target, key };
  };
  // WebKitGTK leaves focus on the body after a click elsewhere, so a stale port would be refocused
  // on the next re-parent. Checked after the event: a port blurred by its own removal is detached
  // by then, and a port still active only lost window focus.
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
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores DOM focus after a port is re-parented between routed rows and the standby rack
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

const GENERIC_SESSION_LABELS = new Set([
  "5h",
  "5h session",
  "Session",
  "Gemini 5h",
  "Claude/GPT 5h",
]);
const GENERIC_WEEKLY_LABELS = new Set(["7d", "Weekly", "Gemini weekly", "Claude/GPT weekly"]);

function rowWindowLabel(
  window: QuotaMicroBarWindow,
  hasFamilyBadge: boolean,
  t: ReturnType<typeof useT>,
): string {
  if (
    window.kind === "session" &&
    (window.label === "5h" ||
      window.label === "5h session" ||
      window.label === "Session" ||
      (hasFamilyBadge && GENERIC_SESSION_LABELS.has(window.label)))
  ) {
    return t("5 hours");
  }
  if (
    window.kind === "weekly" &&
    (window.label === "7d" ||
      window.label === "Weekly" ||
      (hasFamilyBadge && GENERIC_WEEKLY_LABELS.has(window.label)))
  ) {
    return t("Weekly");
  }
  return formatQuotaWindowLabel(window.label, t);
}

/**
 * Compact horizontal allowance scales for active working rows, labeling each window directly and
 * emphasizing the tighter applicable allowance without losing row height alignment.
 */
export function RowQuotaScales({
  windows,
  tightestId,
  hasFamilyBadge,
  now,
  checkedAt,
  freshness,
}: {
  readonly windows: ReadonlyArray<QuotaMicroBarWindow>;
  readonly tightestId: string | null;
  readonly hasFamilyBadge: boolean;
  readonly now: number;
  readonly checkedAt: string | null;
  readonly freshness: QuotaFreshnessKind;
}) {
  const t = useT("grid");
  const { primary, secondary } = splitQuotaTracks(windows);
  const shown = [primary, secondary].filter(
    (entry): entry is QuotaMicroBarWindow => entry !== null,
  );
  const single = shown.length === 1 ? shown[0]! : null;
  const singleReset =
    single !== null ? formatResetCountdown(single.resetsAt ?? undefined, now) : null;
  const age = formatAge(checkedAt, now);
  return (
    <span className="syn-grid-row-scales" data-quota-row-scales="">
      {shown.map((window) => {
        const remaining = Math.round(window.remainingPercent);
        const exhausted = remaining <= 0;
        const isTightest = tightestId !== null && window.id === tightestId;
        const tone =
          exhausted || window.remainingPercent < 10 ? "fail" : window.isWarning ? "warn" : "ok";
        const reset =
          exhausted && shown.length > 1
            ? formatResetCountdown(window.resetsAt ?? undefined, now)
            : null;
        return (
          <span
            key={window.id}
            className="syn-grid-row-scale"
            data-quota-row-window={window.id}
            data-tightest={isTightest ? "" : undefined}
            data-exhausted={exhausted ? "" : undefined}
            data-tone={tone}
          >
            <span className="syn-grid-row-scale-label truncate">
              {rowWindowLabel(window, hasFamilyBadge, t)}
            </span>
            <span
              className="syn-grid-row-meter"
              data-exhausted={exhausted ? "" : undefined}
              style={{ "--grid-meter": `${remaining}%` } as CSSProperties}
              aria-hidden="true"
            />
            <span className="syn-grid-row-scale-val tabular-nums">
              {t("{percent}% left", { percent: remaining })}
              {reset !== null ? ` · ${formatResetDuration(reset, t)}` : ""}
            </span>
          </span>
        );
      })}
      {single !== null ? (
        <span className="syn-grid-row-meta" data-quota-row-meta="">
          <span data-exhausted={single.remainingPercent <= 0 ? "" : undefined}>
            {singleReset === null
              ? t("No reset reported")
              : singleReset === "now"
                ? t("Resets now")
                : t("Resets in {time}", { time: formatResetDuration(singleReset, t) })}
          </span>
          {freshness === "disconnected" ? (
            <span className="syn-grid-row-stale" data-quota-stale="disconnected">
              {t("stale")}
            </span>
          ) : freshness === "probe-failed" ? (
            <span className="syn-grid-row-stale" data-quota-stale="probe-failed">
              {t("refresh failed")}
            </span>
          ) : freshness === "aged" && age !== null ? (
            <span className="syn-grid-row-stale" data-quota-stale="aged">
              {t("stale · {age}", { age })}
            </span>
          ) : age !== null ? (
            <span className="syn-grid-row-age">{age}</span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/** Prepaid USD balance strip for active DeepSeek rows, keeping zero spend and missing daily readings distinct. */
export function RowBalanceReadout({
  account,
  freshness,
}: {
  readonly account: WireServerProviderDashboardBalance | undefined;
  readonly freshness: QuotaFreshnessKind;
}) {
  const t = useT("grid");
  if (account === undefined) {
    return (
      <span className="syn-grid-row-status" data-quota-caption="" data-quota-state="unavailable">
        {t("Balance unavailable")}
      </span>
    );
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
            ? formatDashboardMoney(account.spentToday)
            : account.topUp
              ? t("Top-up")
              : "--"}
        </span>
        <span className="syn-grid-row-balance-sub">
          {account.spentToday !== undefined
            ? t("Today, estimated")
            : account.topUp
              ? t("Top-up detected")
              : t("No daily reading")}
        </span>
      </span>
    </span>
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
  const tone =
    exhausted || window.remainingPercent < 10 ? "fail" : window.isWarning ? "warn" : "ok";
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
      />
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
