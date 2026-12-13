import { memo, useId } from "react";

import { useT } from "../../i18n/index.ts";
import { HOBOTNICA_GLYPH } from "./orbit/hobotnicaGlyph.ts";

const TILE = "M-72 -52 -52 -72H52L72 -52V52L52 72H-52L-72 52Z";
const TRACE =
  "M-69 -24H-43L-30 -11H-22M-69 -16H-47L-34 -3H-21M-71 22H-48L-33 7H-21M-69 30H-44L-29 15H-22";

// Each row of pads encodes the first 32 bits of the corresponding build. Missing data leaves the contacts dark.
function contacts(sha: string | undefined) {
  if (!sha || !/^[\da-f]{8}/iu.test(sha)) return "";
  const bits = Number.parseInt(sha.slice(0, 8), 16).toString(2).padStart(32, "0");
  return [...bits].map((bit, i) => (bit === "1" ? `M${i * 3 - 47} 64v6` : "")).join("");
}

const crest = HOBOTNICA_GLYPH.filter((cell) => cell.kind !== "dome").map((cell) => (
  <rect
    key={cell.row * 11 + cell.col}
    x={cell.col * 4 - 21.5}
    y={cell.row * 4 - 19.5}
    width={3.35}
    height={3.35}
    rx={0.65}
    fill={cell.kind === "eye" || cell.kind === "cursor" ? "var(--ink-primary)" : "currentColor"}
  />
));

export const ReleaseStack = memo(function ReleaseStack({
  bundle,
  server,
}: {
  readonly bundle: string | undefined;
  readonly server: string | undefined;
}) {
  const t = useT("grid");
  const id = useId();
  const stale = Boolean(bundle && server && bundle !== server);
  return (
    <div className="syn-build-stack" data-build-drift={stale || undefined}>
      <svg viewBox="0 0 420 222" aria-hidden="true" fill="none" strokeLinejoin="round">
        <defs>
          <g id={id}>
            <path
              d={TILE}
              fill="var(--surface-rail)"
              stroke="currentColor"
              transform="translate(8 8)"
            />
            <path
              d="M72 -52 80 -44V60L60 80H-44L-52 72"
              stroke="currentColor"
              strokeWidth="5"
              opacity=".38"
            />
            <path d={TILE} fill="var(--surface-panel)" stroke="currentColor" strokeWidth="1.6" />
            <path
              d={TILE}
              fill="currentColor"
              fillOpacity=".09"
              stroke="currentColor"
              opacity=".62"
              transform="scale(.91)"
            />
            {[0, 90, 180, 270].map((angle) => (
              <g key={angle} transform={`rotate(${angle})`} stroke="currentColor">
                <path d={TRACE} strokeWidth=".8" opacity=".65" />
                <path d="M-68 39H-38V60M-62 -26V-48L-48 -62H-28" opacity=".64" strokeWidth="1.25" />
                <circle cx="-51" cy="-51" r="6" opacity=".5" />
                <circle cx="-51" cy="-51" r="2.8" fill="currentColor" />
              </g>
            ))}
            <rect
              x="-28"
              y="-28"
              width="56"
              height="56"
              rx="6"
              fill="var(--surface-canvas)"
              stroke="currentColor"
            />
            <path
              d="M-25 -31H25M-25 31H25M-31 -25V25M31 -25V25"
              stroke="currentColor"
              strokeDasharray="2 2"
              strokeWidth="4"
            />
          </g>
        </defs>
        <g className="syn-stack-server">
          <ellipse
            cx="210"
            cy="141"
            rx="183"
            ry="71"
            stroke="currentColor"
            opacity=".38"
            strokeDasharray="2 5"
          />
          <ellipse
            cx="210"
            cy="141"
            rx="165"
            ry="64"
            stroke="currentColor"
            opacity=".46"
            strokeDasharray="68 32 5 8"
          />
          <g transform="matrix(.98 .45 -.98 .45 210 137)">
            <use href={`#${id}`} />
            <path stroke="currentColor" strokeWidth="1.9" d={contacts(server)} />
          </g>
          <path d="M314 155 354 175H413" stroke="currentColor" />
          <circle cx="314" cy="155" r="3.2" fill="currentColor" />
        </g>
        <g className="syn-stack-ui">
          <path
            d="M110 86V136M310 86V136M210 134V194"
            stroke="currentColor"
            strokeDasharray="2 4"
            opacity=".88"
          />
          <path d="M7 46H66L112 65" stroke="currentColor" />
          <circle cx="112" cy="65" r="3.2" fill="currentColor" />
          <g transform="matrix(.98 .45 -.98 .45 210 78)">
            <use href={`#${id}`} />
            <path stroke="currentColor" strokeWidth="1.9" d={contacts(bundle)} />
            <g transform="rotate(-45)">{crest}</g>
          </g>
        </g>
      </svg>
      <dl>
        <div className="syn-stack-ui">
          <dt>{t("Cockpit build")}</dt>
          <dd title={bundle}>{bundle?.slice(0, 7) || t("Unknown")}</dd>
        </div>
        <div className="syn-stack-server">
          <dt>{t("Server build")}</dt>
          <dd title={server}>{server?.slice(0, 7) || t("Unknown")}</dd>
        </div>
      </dl>
    </div>
  );
});
