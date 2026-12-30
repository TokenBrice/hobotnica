import type { SeatExceptionKind } from "./waveSeatHelpers.ts";

export type CouncilVisualStateKind = "blocking" | "failed" | "approval" | "pending" | "completed";

interface GlyphMark {
  readonly shape: string;
  readonly path: string;
  readonly width: number;
  readonly fillOpacity?: number;
  readonly linecap?: "square";
}

/** Rows size these marks freely, so they are drawn on a 10-unit grid. */
const SEAT_MARKS: Readonly<Record<SeatExceptionKind, GlyphMark>> = {
  blocking_verdict: {
    shape: "chevron",
    path: "M1.2 4.4L5 1.2L8.8 4.4V8.8L5 6L1.2 8.8Z",
    width: 1.25,
    fillOpacity: 0.28,
  },
  failed: { shape: "cross", path: "M2 2L8 8M8 2L2 8", width: 1.6, linecap: "square" },
  needs_you: { shape: "diamond", path: "M5 1L9 5L5 9L1 5Z", width: 1.4 },
};

/** Council marks render at 11px and are drawn on a 12-unit grid. */
const COUNCIL_MARKS: Readonly<Record<CouncilVisualStateKind, GlyphMark>> = {
  blocking: { shape: "chevron", width: 1.9, path: "M2 8.5L6 4L10 8.5" },
  failed: { shape: "cross", width: 1.8, path: "M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" },
  approval: { shape: "diamond", width: 1.5, path: "M6 1.4L10.6 6L6 10.6L1.4 6ZM5.2 6H6.8" },
  pending: { shape: "hollow", width: 1.4, path: "M2.2 2.2H9.8V9.8H2.2Z" },
  completed: { shape: "tick", width: 5.6, path: "M6 2V10" },
};

function GlyphPath({ mark }: { readonly mark: GlyphMark }) {
  return (
    <path
      d={mark.path}
      fill={mark.fillOpacity === undefined ? "none" : "currentColor"}
      fillOpacity={mark.fillOpacity}
      stroke="currentColor"
      strokeWidth={mark.width}
      strokeLinecap={mark.linecap}
    />
  );
}

/**
 * Distinct geometric marks for the three exception states:
 * chevron for blocking verdicts, cross for failed runs, hollow diamond for operator approvals.
 */
export function SeatExceptionGlyph({
  kind,
  size = 10,
  className = "wave-exception-glyph",
}: {
  readonly kind: SeatExceptionKind;
  readonly size?: number;
  readonly className?: string;
}) {
  const mark = SEAT_MARKS[kind];
  return (
    <svg
      aria-hidden="true"
      data-exception-shape={mark.shape}
      width={size}
      height={size}
      viewBox="0 0 10 10"
      className={className}
    >
      <GlyphPath mark={mark} />
    </svg>
  );
}

/** Distinct non-color shape per state so blocking verdicts, failed runs and approvals never merge. */
export function CouncilStateGlyph({
  kind,
  className = "syn-council-state-glyph",
}: {
  readonly kind: CouncilVisualStateKind;
  readonly className?: string | undefined;
}) {
  const mark = COUNCIL_MARKS[kind];
  return (
    <svg
      viewBox="0 0 12 12"
      width={11}
      height={11}
      aria-hidden="true"
      focusable="false"
      data-state-shape={mark.shape}
      className={className}
    >
      <GlyphPath mark={mark} />
    </svg>
  );
}
