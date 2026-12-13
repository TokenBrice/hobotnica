import type { SeatExceptionKind } from "./waveSeatHelpers.ts";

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
  if (kind === "blocking_verdict") {
    return (
      <svg
        aria-hidden="true"
        data-exception-shape="chevron"
        width={size}
        height={size}
        viewBox="0 0 10 10"
        className={className}
      >
        <path
          d="M1.2 4.4L5 1.2L8.8 4.4V8.8L5 6L1.2 8.8Z"
          fill="currentColor"
          fillOpacity={0.28}
          stroke="currentColor"
          strokeWidth={1.25}
          strokeLinejoin="miter"
        />
      </svg>
    );
  }
  if (kind === "failed") {
    return (
      <svg
        aria-hidden="true"
        data-exception-shape="cross"
        width={size}
        height={size}
        viewBox="0 0 10 10"
        className={className}
      >
        <path
          d="M2 2L8 8M8 2L2 8"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="square"
        />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      data-exception-shape="diamond"
      width={size}
      height={size}
      viewBox="0 0 10 10"
      className={className}
    >
      <polygon points="5,1 9,5 5,9 1,5" fill="none" stroke="currentColor" strokeWidth={1.4} />
    </svg>
  );
}
