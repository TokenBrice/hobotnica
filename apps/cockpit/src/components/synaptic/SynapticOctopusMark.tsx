import type { ShellPosture } from "../../state/neuralTape.ts";

export interface SynapticOctopusMarkProps {
  readonly className?: string | undefined;
  readonly posture?: ShellPosture | undefined;
}

// Dot-matrix cephalopod after public/favicon.svg: mantle, eyes, cyan visor, five provider arms.
const MATRIX = [
  "..LLLLL..",
  ".BdddddB.",
  "BdIdddddB",
  "BddIddddB",
  "BdIddcccB",
  ".BBBBBBB.",
  "1.2.3.4.5",
  "1...3...5",
] as const;

const CELL_FILL: Readonly<Record<string, readonly [string, number]>> = {
  L: ["var(--ink-primary)", 0.82],
  B: ["var(--accent-brand)", 1],
  d: ["var(--surface-canvas)", 0.94],
  I: ["var(--ink-primary)", 1],
  c: ["var(--syn-cyan)", 1],
  "1": ["var(--provider-claude)", 1],
  "2": ["var(--provider-gemini)", 1],
  "3": ["var(--provider-codex)", 1],
  "4": ["var(--provider-glm)", 1],
  "5": ["var(--provider-grok)", 1],
};

const PITCH = 2.4;
const CELL = 2;
const MATRIX_X = 20 - (MATRIX[0].length * PITCH - (PITCH - CELL)) / 2;
const MATRIX_Y = 20.6 - (MATRIX.length * PITCH - (PITCH - CELL)) / 2;

const CELLS = MATRIX.flatMap((row, y) =>
  [...row].flatMap((code, x) => {
    const fill = CELL_FILL[code];
    return fill === undefined
      ? []
      : [{ key: `${x}:${y}`, x: MATRIX_X + x * PITCH, y: MATRIX_Y + y * PITCH, fill }];
  }),
);

const point = (radius: number, deg: number) => {
  const rad = ((deg - 90) * Math.PI) / 180;
  return `${(20 + radius * Math.cos(rad)).toFixed(2)} ${(20 + radius * Math.sin(rad)).toFixed(2)}`;
};

// Twelve 30 degree orbital segments with a 9 degree gap; index 0, 3, 6, 9 sit on the cardinals.
const RING = Array.from({ length: 12 }, (_, index) => {
  const start = index * 30 - 15 + 4.5;
  return `M${point(18.2, start)}A18.2 18.2 0 0 1 ${point(18.2, start + 21)}`;
});

const HEX = Array.from({ length: 6 }, (_, index) => point(14.6, index * 60)).join("L");

const POSTURE_RING: Readonly<
  Record<ShellPosture, { readonly color: string; readonly lit: (index: number) => boolean }>
> = {
  nominal: { color: "var(--syn-cyan)", lit: (index) => index % 3 === 0 },
  working: { color: "var(--syn-cyan)", lit: () => true },
  hazard: { color: "var(--status-needs-you)", lit: () => true },
  collision: { color: "var(--status-failed)", lit: (index) => index % 2 === 0 },
};

/** Hex-matrix cephalopod crest; its orbital ring re-tints with the shell posture. */
export function SynapticOctopusMark({
  className = "h-7 w-7",
  posture = "nominal",
}: SynapticOctopusMarkProps) {
  const ring = POSTURE_RING[posture];
  return (
    <svg
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      data-posture={posture}
      className={className}
    >
      <g strokeWidth={1.6} strokeLinecap="butt">
        {RING.map((d, index) => {
          const lit = ring.lit(index);
          return (
            <path
              key={d}
              d={d}
              data-ring-segment={lit ? "lit" : "dim"}
              stroke={lit ? ring.color : "var(--accent-brand)"}
              strokeOpacity={lit ? 1 : 0.38}
            />
          );
        })}
      </g>
      <path
        d={`M${HEX}Z`}
        fill="var(--surface-panel)"
        stroke="var(--syn-brand-border)"
        strokeWidth={0.9}
      />
      <g shapeRendering="crispEdges">
        {CELLS.map((cell) => (
          <rect
            key={cell.key}
            x={cell.x.toFixed(2)}
            y={cell.y.toFixed(2)}
            width={CELL}
            height={CELL}
            rx={0.4}
            fill={cell.fill[0]}
            fillOpacity={cell.fill[1]}
          />
        ))}
      </g>
    </svg>
  );
}
