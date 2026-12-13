/** An account has no capacity denominator. Keep its mark distinct from a percentage dial. */
export function BalanceMark({
  available,
  size,
}: {
  readonly available: boolean;
  readonly size?: number;
}) {
  return (
    <span
      className="syn-mesh-dial"
      style={{ color: available ? "var(--provider-deepseek)" : "var(--ink-muted)", flexShrink: 0 }}
      aria-hidden="true"
    >
      <svg
        width={size ?? 58}
        height={size ?? 58}
        viewBox="0 0 64 64"
        fill="none"
        stroke="currentColor"
      >
        <path d="M32 3 57 17v30L32 61 7 47V17Z" strokeDasharray="13 2 3 2 7 2" />
        <path
          d="M32 9 52 20v24L32 55 12 44V20Z"
          fill="currentColor"
          fillOpacity=".1"
          strokeOpacity=".46"
        />
        <path d="M8 25v14m48-14v14M26 7l6-4 6 4M26 57l6 4 6-4" strokeWidth="2.5" />
        <g transform="translate(32 32)" strokeWidth="1.8">
          <path d="m-12-5 12-7 12 7-12 7Z" fill="currentColor" fillOpacity=".32" />
          <path d="m-12 0 12 7 12-7M-12 5l12 7 12-7" />
        </g>
      </svg>
    </span>
  );
}
