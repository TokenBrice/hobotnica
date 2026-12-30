// Pure inline SVG with token colors and no stylesheet import, so eager chrome (Topbar, Dock) and
// lazy lenses can share these meters without adding entry CSS.
import type {
  NeuralTapeKind,
  NeuralTapeSample,
  WorkspaceDiffStat,
} from "../../state/neuralTape.ts";
import { useT } from "../../i18n/index.ts";
import { clampPercent as clampFinitePercent } from "../../state/formatHelpers.ts";

export type HudMeterTone = "default" | "warn" | "critical" | "success";
export type HudLedSegments = 8 | 10 | 16 | 24;
export type BlastRadiusScope = "worktree" | "main" | "full-access";

const TONE_COLOR: Readonly<Record<HudMeterTone, string>> = {
  default: "var(--syn-cyan)",
  warn: "var(--status-needs-you)",
  critical: "var(--status-failed)",
  success: "var(--status-success)",
};
const UNLIT = "var(--ink-faint)";

function clampPercent(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? clampFinitePercent(value) : null;
}

/** Number of lit cells for a percentage; any non-zero usage lights at least one cell. */
function litSegmentCount(percent: number | null | undefined, segments: number): number {
  const clamped = clampPercent(percent);
  if (clamped === null || clamped === 0) return 0;
  return Math.min(segments, Math.max(1, Math.round((clamped / 100) * segments)));
}

/** Warn from 75% and go critical from 90% unless the caller pins a tone. */
export function resolveQuotaTone(
  percent: number | null | undefined,
  tone?: HudMeterTone,
): HudMeterTone {
  if (tone !== undefined) return tone;
  const clamped = clampPercent(percent);
  if (clamped === null) return "default";
  return clamped >= 90 ? "critical" : clamped >= 75 ? "warn" : "default";
}

export interface HudLedMeterProps {
  readonly percent: number | null;
  /** Leading share served from cache; those cells render dimmed. */
  readonly cachedPercent?: number | null;
  /** Draws an amber notch, such as an auto-compact threshold. */
  readonly thresholdPercent?: number | null;
  readonly segments?: HudLedSegments;
  readonly tone?: HudMeterTone;
  readonly width?: number;
  readonly height?: number;
  readonly ariaLabel: string;
  readonly className?: string;
}

export function HudLedMeter({
  percent,
  cachedPercent = null,
  thresholdPercent = null,
  segments = 24,
  tone = "default",
  width = 96,
  height = 8,
  ariaLabel,
  className,
}: HudLedMeterProps) {
  const t = useT("fleet");
  const value = clampPercent(percent);
  const lit = litSegmentCount(value, segments);
  const cached = Math.min(lit, litSegmentCount(cachedPercent, segments));
  const threshold = clampPercent(thresholdPercent);
  const color = TONE_COLOR[tone];
  // Integer cell edges keep crispEdges from smearing cells at any width.
  const edge = (index: number) => Math.round((index * (width + 1)) / segments);
  return (
    <svg
      // ARIA 1.2 requires aria-valuenow on role="meter", so unknown usage reads as a labelled image.
      {...(value === null
        ? { role: "img", "aria-label": t("{label}: No data", { label: ariaLabel }) }
        : {
            role: "meter",
            "aria-label": ariaLabel,
            "aria-valuemin": 0,
            "aria-valuemax": 100,
            "aria-valuenow": Math.round(value),
          })}
      data-tone={tone}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      shapeRendering="crispEdges"
      className={className}
    >
      {Array.from({ length: segments }, (_, index) => {
        const x = edge(index);
        const cellWidth = Math.max(1, edge(index + 1) - 1 - x);
        if (index >= lit) {
          return (
            <rect
              key={index}
              data-cell="unlit"
              x={x + 0.5}
              y={0.5}
              width={Math.max(0, cellWidth - 1)}
              height={height - 1}
              fill="none"
              stroke={UNLIT}
              strokeOpacity={0.55}
            />
          );
        }
        const head = tone === "default" && index === lit - 1 && lit > cached;
        return (
          <rect
            key={index}
            data-cell={index < cached ? "cached" : "lit"}
            x={x}
            y={0}
            width={cellWidth}
            height={height}
            fill={head ? "var(--accent-brand)" : color}
            fillOpacity={index < cached ? 0.42 : 1}
          />
        );
      })}
      {threshold === null ? null : (
        <rect
          data-threshold={Math.round(threshold)}
          x={Math.min(width - 1, Math.round((threshold / 100) * width))}
          y={0}
          width={1}
          height={height}
          fill="var(--status-needs-you)"
        />
      )}
    </svg>
  );
}

const TAPE_COLOR: Readonly<Record<NeuralTapeKind, string>> = {
  idle: "var(--syn-cyan)",
  read: "var(--syn-cyan)",
  tool: "var(--syn-cyan)",
  edit: "var(--accent-brand)",
  gate: "var(--status-needs-you)",
  error: "var(--status-failed)",
};

export interface NeuralTapeSparkProps {
  readonly samples: ReadonlyArray<NeuralTapeSample>;
  /** The seat stopped reporting; the trace collapses to an amber baseline. */
  readonly stalled?: boolean;
  readonly buckets?: number;
  readonly width?: number;
  readonly height?: number;
  readonly ariaLabel?: string;
  readonly className?: string;
}

export function NeuralTapeSpark({
  samples,
  stalled = false,
  buckets = 24,
  width = 64,
  height = 14,
  ariaLabel,
  className,
}: NeuralTapeSparkProps) {
  const t = useT("fleet");
  const label = ariaLabel ?? t("Activity tape");
  const visible = samples.slice(-buckets);
  const step = width / buckets;
  const baseline = height - 1;
  const yOf = (intensity: number) =>
    (baseline - Math.min(1, Math.max(0, intensity)) * (height - 2)).toFixed(2);
  const offset = buckets - visible.length;
  const points = visible.flatMap((sample, index) => {
    const y = yOf(stalled ? 0 : sample.intensity);
    return [
      `${((offset + index) * step).toFixed(2)},${y}`,
      `${((offset + index + 1) * step).toFixed(2)},${y}`,
    ];
  });
  const last = visible.at(-1);
  const stroke = stalled ? "var(--status-needs-you)" : TAPE_COLOR[last?.kind ?? "idle"];
  return (
    <svg
      role="img"
      aria-label={stalled ? t("{label}, stalled", { label }) : label}
      data-stalled={stalled ? "true" : "false"}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={className}
    >
      <line
        x1={0}
        y1={baseline + 0.5}
        x2={width}
        y2={baseline + 0.5}
        stroke={stalled ? "var(--status-needs-you)" : UNLIT}
        strokeOpacity={stalled ? 0.9 : 0.45}
        strokeWidth={1}
      />
      {points.length === 0 ? null : (
        <polyline
          points={points.join(" ")}
          fill="none"
          stroke={stroke}
          strokeWidth={1.25}
          strokeLinejoin="miter"
          strokeLinecap="square"
        />
      )}
    </svg>
  );
}

export interface DiffTapeBarProps {
  readonly stat: WorkspaceDiffStat | null;
  readonly commitCount?: number | null;
  readonly dirtyFileCount?: number | null;
  readonly className?: string;
}

const DIFF_CELLS = 10;

export function DiffTapeBar({
  stat,
  commitCount = null,
  dirtyFileCount = null,
  className,
}: DiffTapeBarProps) {
  const t = useT("fleet");
  const additions = stat?.additions ?? 0;
  const deletions = stat?.deletions ?? 0;
  const total = additions + deletions;
  const addCells = total === 0 ? 0 : Math.round((additions / total) * DIFF_CELLS);
  const changedCells = total === 0 ? 0 : DIFF_CELLS;
  const meta = [
    commitCount === null ? null : `${commitCount}c`,
    dirtyFileCount ? t("{count} dirty", { count: dirtyFileCount }) : null,
  ].filter((part) => part !== null);
  const label = [stat === null ? null : `+${additions} -${deletions}`, ...meta]
    .filter((part) => part !== null)
    .join(", ");
  return (
    <span
      data-slot="diff-tape"
      role="img"
      aria-label={label || t("No workspace diff")}
      className={`inline-flex items-center gap-1.5 font-mono text-2xs tabular-nums ${className ?? ""}`}
    >
      <svg
        width={DIFF_CELLS * 4 - 1}
        height={6}
        viewBox={`0 0 ${DIFF_CELLS * 4 - 1} 6`}
        shapeRendering="crispEdges"
        aria-hidden="true"
      >
        {Array.from({ length: DIFF_CELLS }, (_, index) =>
          index < changedCells ? (
            <rect
              key={index}
              data-cell={index < addCells ? "add" : "del"}
              x={index * 4}
              y={0}
              width={3}
              height={6}
              fill={index < addCells ? "var(--status-success)" : "var(--status-failed)"}
            />
          ) : (
            <rect
              key={index}
              x={index * 4 + 0.5}
              y={0.5}
              width={2}
              height={5}
              fill="none"
              stroke={UNLIT}
              strokeOpacity={0.55}
            />
          ),
        )}
      </svg>
      {stat === null ? null : (
        <span aria-hidden="true">
          <span style={{ color: "var(--status-success)" }}>+{additions}</span>{" "}
          <span style={{ color: "var(--status-failed)" }}>-{deletions}</span>
        </span>
      )}
      {meta.length === 0 ? null : (
        <span aria-hidden="true" style={{ color: "var(--ink-muted)" }}>
          {meta.map((part) => `· ${part}`).join(" ")}
        </span>
      )}
    </span>
  );
}

const BLAST_RINGS: ReadonlyArray<{
  readonly scope: BlastRadiusScope;
  readonly radius: number;
  readonly color: string;
}> = [
  { scope: "worktree", radius: 8, color: "var(--status-success)" },
  { scope: "main", radius: 16, color: "var(--status-needs-you)" },
  { scope: "full-access", radius: 24, color: "var(--status-failed)" },
];

const BLAST_LABEL: Readonly<Record<BlastRadiusScope, string>> = {
  worktree: "isolated worktree",
  main: "main checkout",
  "full-access": "full access",
};

export interface BlastRadiusRadarProps {
  readonly scope: BlastRadiusScope;
  readonly size?: number;
  readonly className?: string;
}

/** Rings light from the inside out up to the seat's reach: worktree, main checkout, full access. */
export function BlastRadiusRadar({ scope, size = 56, className }: BlastRadiusRadarProps) {
  const t = useT("fleet");
  const reach = BLAST_RINGS.findIndex((ring) => ring.scope === scope);
  return (
    <svg
      role="img"
      aria-label={t("Blast radius: {scope}", { scope: t(BLAST_LABEL[scope]) })}
      data-scope={scope}
      width={size}
      height={size}
      viewBox="0 0 56 56"
      className={className}
    >
      <path d="M28 2V54M2 28H54" stroke={UNLIT} strokeOpacity={0.35} strokeWidth={0.75} />
      {BLAST_RINGS.toReversed().map((ring, reversedIndex) => {
        const index = BLAST_RINGS.length - 1 - reversedIndex;
        const lit = index <= reach;
        return (
          <circle
            key={ring.scope}
            data-ring={ring.scope}
            data-lit={lit ? "true" : "false"}
            cx={28}
            cy={28}
            r={ring.radius}
            fill={index === reach ? ring.color : "none"}
            fillOpacity={index === reach ? 0.12 : 0}
            stroke={lit ? ring.color : UNLIT}
            strokeOpacity={lit ? 0.95 : 0.4}
            strokeWidth={index === reach ? 1.75 : 1}
            strokeDasharray={lit ? undefined : "2 3"}
          />
        );
      })}
      <circle cx={28} cy={28} r={1.75} fill={BLAST_RINGS[reach]?.color ?? UNLIT} />
    </svg>
  );
}
