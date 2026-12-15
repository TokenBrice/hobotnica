import type { CSSProperties, ReactNode } from "react";

import { resolveProviderVisualMeta, type CanonicalProviderKey } from "../state/providerOptions.ts";

export type ProviderSpeciesKey = CanonicalProviderKey | "custom";

export type ProviderSpeciesMotif =
  | "woven-loom"
  | "twin-prism"
  | "monolith-grid"
  | "sonar-arcs"
  | "orthogonal-lattice"
  | "harmonic-waveform"
  | "reticle-crosshair";

const SPECIES_MOTIF: Readonly<Record<ProviderSpeciesKey, ProviderSpeciesMotif>> = {
  claude: "woven-loom",
  gemini: "twin-prism",
  codex: "monolith-grid",
  deepseek: "sonar-arcs",
  glm: "orthogonal-lattice",
  grok: "harmonic-waveform",
  custom: "reticle-crosshair",
};

const HIGH_TIER_EFFORTS = new Set(["high", "xhigh", "max"]);

export interface ProviderSpeciesAuraProps {
  readonly provider: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly size: number;
  readonly framed?: boolean | undefined;
}

export function resolveProviderSpeciesMotif(provider: string | null | undefined): {
  readonly key: ProviderSpeciesKey;
  readonly motif: ProviderSpeciesMotif;
  readonly colorVar: string;
} {
  const meta = resolveProviderVisualMeta(provider);
  return {
    key: meta.key,
    motif: SPECIES_MOTIF[meta.key],
    colorVar: meta.colorVar,
  };
}

function renderSpeciesGeometry(motif: ProviderSpeciesMotif): ReactNode {
  switch (motif) {
    case "woven-loom":
      return (
        <g stroke="currentColor" strokeWidth={0.85} strokeOpacity={0.3}>
          <path d="M5 13 Q20 6.5 35 13" />
          <path d="M5 27 Q20 33.5 35 27" />
          <path d="M13 5 Q6.5 20 13 35" />
          <path d="M27 5 Q33.5 20 27 35" />
          <circle cx={11} cy={11} r={0.9} fill="currentColor" fillOpacity={0.32} stroke="none" />
          <circle cx={29} cy={29} r={0.9} fill="currentColor" fillOpacity={0.32} stroke="none" />
        </g>
      );
    case "twin-prism":
      return (
        <g stroke="currentColor" strokeWidth={0.85} strokeOpacity={0.3}>
          <polygon points="20,3.5 36.5,20 20,36.5 3.5,20" />
          <polygon points="20,7.5 32.5,20 20,32.5 7.5,20" strokeOpacity={0.2} />
          <path d="M20 3.5 L20 7.5 M36.5 20 L32.5 20 M20 36.5 L20 32.5 M3.5 20 L7.5 20" />
        </g>
      );
    case "monolith-grid":
      return (
        <g
          stroke="currentColor"
          strokeWidth={0.85}
          strokeOpacity={0.28}
          shapeRendering="crispEdges"
        >
          <path d="M9 5 H31 L35 9 V31 L31 35 H9 L5 31 V9 Z" strokeOpacity={0.2} />
          <path d="M10 5 V10 M30 5 V10 M10 30 V35 M30 30 V35" />
          <path d="M5 12 H10 M30 12 H35 M5 28 H10 M30 28 H35" />
        </g>
      );
    case "sonar-arcs":
      return (
        <g stroke="currentColor" strokeWidth={0.85} strokeOpacity={0.3} strokeLinecap="round">
          <path d="M20 6.5 A13.5 13.5 0 0 1 33.5 20" />
          <path d="M20 3.5 A16.5 16.5 0 0 1 36.5 20" strokeOpacity={0.22} />
          <path d="M20 33.5 A13.5 13.5 0 0 1 6.5 20" />
          <path d="M20 36.5 A16.5 16.5 0 0 1 3.5 20" strokeOpacity={0.22} />
          <path d="M28.5 11.5 L32 8 M11.5 28.5 L8 32" strokeOpacity={0.26} />
        </g>
      );
    case "orthogonal-lattice":
      return (
        <g stroke="currentColor" strokeWidth={0.85} strokeOpacity={0.3} shapeRendering="crispEdges">
          <path d="M5 12 V7 H12 M28 7 H35 V12 M35 28 V33 H28 M12 33 H5 V28" />
          <path
            d="M10 10 H14 V14 M30 10 H26 V14 M10 30 H14 V26 M30 30 H26 V26"
            strokeOpacity={0.22}
          />
          <path d="M20 4 V8 M20 32 V36 M4 20 H8 M32 20 H36" strokeOpacity={0.22} />
        </g>
      );
    case "harmonic-waveform":
      return (
        <g stroke="currentColor" strokeWidth={0.9} strokeOpacity={0.3} strokeLinecap="round">
          <path d="M4 11 Q9.5 6.5 15 11 T25 11 T36 11" />
          <path d="M4 29 Q9.5 33.5 15 29 T25 29 T36 29" />
          <path d="M6 17 V23 M34 17 V23" strokeOpacity={0.22} />
        </g>
      );
    case "reticle-crosshair":
      return (
        <g stroke="currentColor" strokeWidth={0.85} strokeOpacity={0.26}>
          <path d="M20 3.5 V9.5 M20 30.5 V36.5 M3.5 20 H9.5 M30.5 20 H36.5" />
          <circle cx={20} cy={20} r={13} strokeDasharray="2.5 3.5" strokeOpacity={0.22} />
        </g>
      );
  }
}

/** Deterministic inline SVG backdrop motif and tier ring rendered behind fallback provider icons. */
export function ProviderSpeciesAura({
  provider,
  effort,
  size,
  framed = true,
}: ProviderSpeciesAuraProps) {
  const { key, motif, colorVar } = resolveProviderSpeciesMotif(provider);
  const normalizedEffort = effort?.trim().toLowerCase() ?? "";
  const tier = HIGH_TIER_EFFORTS.has(normalizedEffort) ? "high" : "standard";
  const showDetailRing = size >= 20;
  const style = { color: colorVar } as CSSProperties;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      data-species-aura={key}
      data-species-motif={motif}
      data-aura-tier={tier}
      style={style}
      className="pointer-events-none absolute inset-0 h-full w-full"
    >
      <circle
        cx={20}
        cy={20}
        r={framed ? 16.5 : 17.8}
        stroke="currentColor"
        strokeWidth={0.75}
        strokeOpacity={tier === "high" ? 0.34 : 0.22}
        strokeDasharray={tier === "high" ? "8 2.5" : "5 3.5"}
      />
      {showDetailRing && tier === "high" ? (
        <circle
          cx={20}
          cy={20}
          r={14.2}
          stroke="currentColor"
          strokeWidth={0.65}
          strokeOpacity={0.2}
          strokeDasharray="3 4"
        />
      ) : null}
      {renderSpeciesGeometry(motif)}
    </svg>
  );
}
