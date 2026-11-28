import type { WireProjectIcon, WireProjectIconColor } from "@hobotnica/contracts/cockpitWireTypes";
import { useState } from "react";

export interface ProjectMonogramProps {
  readonly title: string;
  readonly projectIcon?: WireProjectIcon | null | undefined;
  readonly faviconUrl?: string | null | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly className?: string | undefined;
}

const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

const PROJECT_MONOGRAM_PALETTE: ReadonlyArray<string> = [
  "#94a3b8",
  "#34d399",
  "#38bdf8",
  "#a78bfa",
  "#e0835a",
  "#fbbf24",
  "#f472b6",
  "#2dd4bf",
  "#818cf8",
  "#fb7185",
];

const PROJECT_ICON_COLOR_HEX: Readonly<Record<WireProjectIconColor, string>> = {
  gray: "#94a3b8",
  red: "#f87171",
  orange: "#fb923c",
  amber: "#fbbf24",
  yellow: "#facc15",
  lime: "#a3e635",
  green: "#4ade80",
  emerald: "#34d399",
  teal: "#2dd4bf",
  cyan: "#22d3ee",
  sky: "#38bdf8",
  blue: "#60a5fa",
  indigo: "#818cf8",
  violet: "#a78bfa",
  purple: "#c084fc",
  fuchsia: "#e879f9",
  pink: "#f472b6",
  rose: "#fb7185",
};

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitGraphemes(value: string): ReadonlyArray<string> {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(value), (part) => part.segment);
  }
  return Array.from(value);
}

export function deriveProjectInitials(title: string): string {
  const normalized = title.normalize("NFKC").trim();
  if (normalized.length === 0) return "PR";

  const tokens = normalized
    .split(/[-_\s]+/u)
    .map((segment) => segment.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((segment) => segment.length > 0);

  if (tokens.length === 0) {
    const first = splitGraphemes(normalized)[0];
    return first ? first.toUpperCase() : "PR";
  }

  const firstChars = splitGraphemes(tokens[0]!);
  const first = firstChars[0] ?? "P";
  if (SINGLE_GLYPH_SCRIPT.test(first)) {
    return first;
  }

  if (tokens.length >= 2) {
    const second = splitGraphemes(tokens[1]!)[0] ?? "";
    return `${first}${second}`.toUpperCase();
  }

  const second = firstChars[1] ?? "";
  return `${first}${second}`.toUpperCase();
}

export function deriveProjectHue(title: string): string {
  const seed = title.normalize("NFKC").trim().toLowerCase() || "project";
  let hash = 0;
  for (const ch of seed) {
    hash = (Math.imul(hash, 31) + (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return PROJECT_MONOGRAM_PALETTE[hash % PROJECT_MONOGRAM_PALETTE.length] ?? "#94a3b8";
}

export function isSafeFaviconUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (/^\/[^/\\]/u.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function ProjectMonogram({
  title,
  projectIcon,
  faviconUrl,
  size = "sm",
  className,
}: ProjectMonogramProps) {
  const [failedFaviconUrl, setFailedFaviconUrl] = useState<string | null>(null);
  const sizeClass = size === "md" ? "h-5 w-5" : "h-4 w-4";
  const radiusClass = size === "md" ? "rounded-[5px]" : "rounded-[4px]";
  const wrapperClass = className
    ? `inline-flex ${sizeClass} shrink-0 items-center justify-center ${className}`
    : `inline-flex ${sizeClass} shrink-0 items-center justify-center`;

  if (projectIcon?.kind === "emoji" && projectIcon.emoji.trim().length > 0) {
    return (
      <span
        aria-hidden="true"
        data-slot="project-monogram"
        data-variant="emoji"
        className={`${wrapperClass} ${radiusClass} bg-[var(--surface-elevated)] leading-none select-none ${
          size === "md" ? "text-ui" : "text-2xs"
        }`}
      >
        {projectIcon.emoji.trim()}
      </span>
    );
  }

  const safeFaviconUrl = isSafeFaviconUrl(faviconUrl) ? faviconUrl.trim() : null;
  if (
    projectIcon?.kind !== "monogram" &&
    projectIcon?.kind !== "lucide" &&
    safeFaviconUrl !== null &&
    failedFaviconUrl !== safeFaviconUrl
  ) {
    return (
      <span
        aria-hidden="true"
        data-slot="project-monogram"
        data-variant="favicon"
        className={wrapperClass}
      >
        <img
          src={safeFaviconUrl}
          alt=""
          className={`h-full w-full ${radiusClass} object-contain`}
          onError={() => setFailedFaviconUrl(safeFaviconUrl)}
        />
      </span>
    );
  }

  const explicitMonogram =
    projectIcon?.kind === "monogram"
      ? splitGraphemes(projectIcon.text.normalize("NFKC").trim()).slice(0, 2).join("").toUpperCase()
      : "";
  const text = explicitMonogram.length > 0 ? explicitMonogram : deriveProjectInitials(title);
  const colorHex =
    projectIcon?.kind === "monogram" || projectIcon?.kind === "lucide"
      ? (PROJECT_ICON_COLOR_HEX[projectIcon.color] ?? deriveProjectHue(title))
      : deriveProjectHue(title);
  const graphemeCount = splitGraphemes(text).length;

  return (
    <span
      aria-hidden="true"
      data-slot="project-monogram"
      data-variant={explicitMonogram.length > 0 ? "monogram" : "auto"}
      className={wrapperClass}
      style={{ color: colorHex }}
    >
      <svg
        viewBox="0 0 16 16"
        className={`h-full w-full overflow-hidden ${radiusClass} font-mono select-none`}
        style={{
          backgroundColor: "color-mix(in srgb, currentColor 16%, transparent)",
        }}
      >
        <text
          x="8"
          y="10.8"
          textAnchor="middle"
          fill="currentColor"
          className="font-mono"
          fontSize="8.25"
          fontWeight="700"
          textLength={graphemeCount <= 1 ? 6 : 11.5}
          lengthAdjust="spacingAndGlyphs"
          textRendering="geometricPrecision"
        >
          {text}
        </text>
      </svg>
    </span>
  );
}
