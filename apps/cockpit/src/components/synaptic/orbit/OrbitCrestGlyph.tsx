import { memo } from "react";

import {
  CREST_DISC,
  GLYPH_ARMS,
  GLYPH_PROMPT,
  HOBOTNICA_GLYPH,
  glyphArmAlpha,
  glyphCellBox,
  glyphCellCenter,
} from "./hobotnicaGlyph.ts";
import { ORBIT_CX, ORBIT_CY, ORBIT_LIFT, ORBIT_TILT, type OrbitSeverity } from "./orbitScene.ts";

/* SVG tier of the crest for Stealth, forced colors and a lost canvas: the painter's geometry,
 * flat fills instead of bloom. Everything here is static, computed once per module. */

const f = (value: number) => Number(value.toFixed(2));
const { cx, cy, r } = CREST_DISC;
const RING_RADIUS = r + 1;

const RING = Array.from({ length: 8 }, (_, index) => {
  const start = (index * Math.PI * 2) / 8 + 0.04;
  const end = ((index + 1) * Math.PI * 2) / 8 - 0.04;
  const at = (angle: number) =>
    `${f(cx + RING_RADIUS * Math.cos(angle))} ${f(cy + RING_RADIUS * Math.sin(angle))}`;
  return {
    d: `M ${at(start)} A ${RING_RADIUS} ${RING_RADIUS} 0 0 1 ${at(end)}`,
    signal: index % 2 === 0,
  };
});

const JOINTS = GLYPH_ARMS.map((arm, index) => ({
  arm: index,
  d: arm
    .map(({ col, row }, step) => {
      const { x, y } = glyphCellCenter(col, row);
      return `${step === 0 ? "M" : "L"} ${f(x)} ${f(y)}`;
    })
    .join(" "),
}));

const CELLS = HOBOTNICA_GLYPH.map((cell) => ({ cell, box: glyphCellBox(cell) }));

const CHEVRON = GLYPH_PROMPT.chevron
  .map(({ col, row }) => {
    const { x, y } = glyphCellCenter(col, row);
    return `${f(x)},${f(y)}`;
  })
  .join(" ");

const CURSOR = (() => {
  const first = glyphCellBox(GLYPH_PROMPT.cursor[0]!);
  const last = glyphCellBox(GLYPH_PROMPT.cursor.at(-1)!);
  const y = f(first.y + first.size + 1.8);
  return `M ${f(first.x)} ${y} L ${f(last.x + last.size)} ${y}`;
})();

export const OrbitCrestGlyph = memo(function OrbitCrestGlyph({
  severity,
}: {
  readonly severity: OrbitSeverity;
}) {
  return (
    <g
      className="syn-orbit-crest-glyph"
      data-slot="constellation-crest-glyph"
      data-posture={severity}
      transform={`translate(${ORBIT_CX} ${ORBIT_CY - ORBIT_LIFT})`}
    >
      <ellipse className="syn-orbit-crest-rim" cx={0} cy={0} rx={112} ry={f(112 * ORBIT_TILT)} />
      <circle className="syn-orbit-crest-disc" cx={cx} cy={cy} r={r} />
      {RING.map((segment) => (
        <path
          key={segment.d}
          className="syn-orbit-crest-ring"
          data-signal={segment.signal ? "true" : "false"}
          d={segment.d}
        />
      ))}
      {JOINTS.map((joint) => (
        <path key={joint.arm} className="syn-orbit-crest-joint" data-arm={joint.arm} d={joint.d} />
      ))}
      {CELLS.map(({ cell, box }) => (
        <rect
          key={`${cell.col}:${cell.row}`}
          data-cell={cell.kind}
          data-arm={cell.arm ?? undefined}
          x={f(box.x)}
          y={f(box.y)}
          width={f(box.size)}
          height={f(box.size)}
          rx={f(box.radius)}
          fillOpacity={cell.segment === null ? undefined : glyphArmAlpha(cell.segment)}
        />
      ))}
      <polyline className="syn-orbit-crest-prompt" data-prompt="chevron" points={CHEVRON} />
      <path className="syn-orbit-crest-prompt" data-prompt="cursor" d={CURSOR} />
    </g>
  );
});
