import DOMPurify, { type DOMPurify as DOMPurifyInstance } from "dompurify";
import { Check, Code2, Copy, Eye, Maximize2, Minimize2 } from "lucide-react";
import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import { useCopyFeedback } from "./useTimedFeedback.ts";
import { useT } from "../i18n/index.ts";

type PeleLazyModule = typeof import("pele/lazy");
type PeleDiagramType = import("pele/lazy").DiagramType;
type PeleMounted = import("pele/lazy").Mounted;

export interface MermaidDiagramProps {
  readonly source: string;
  readonly streaming?: boolean | undefined;
}

const PELE_THEME_STYLE = {
  "--pele-bg": "var(--surface-code)",
  "--pele-fg": "var(--ink-primary)",
  "--pele-muted": "var(--ink-secondary)",
  "--pele-line": "var(--ink-muted)",
  "--pele-surface": "var(--surface-elevated)",
  "--pele-surface-alt": "var(--surface-canvas)",
  "--pele-border": "var(--hairline-strong)",
  "--pele-accent": "var(--accent-brand)",
  "--pele-critical": "var(--status-failed)",
} as CSSProperties;

const MERMAID_OUTPUT_LIMIT_BYTES = 512 * 1024;
const MERMAID_STREAM_SETTLE_MS = 250;
const MERMAID_ERROR_SETTLE_MS = 300;
const UNSAFE_SVG_STYLE_PATTERN =
  /(?:url\s*\(|position\s*:|@import|expression\s*\(|image(?:-set)?\s*\(|animation(?:-|\s*:)|\\|\/\*)/i;
const SAFE_SVG_CLASS_PATTERN = /^pele(?:-[a-z0-9_-]+)?$/i;
const SVG_PAINT_REFERENCE_ATTRS = [
  "fill",
  "stroke",
  "filter",
  "mask",
  "clip-path",
  "color-profile",
  "marker-start",
  "marker-mid",
  "marker-end",
] as const;
const SVG_URL_FUNC_PATTERN = /url\s*\(/i;
const SAFE_LOCAL_SVG_URL_PATTERN =
  /^url\(\s*(?:'#[A-Za-z0-9_-]+'|"#[A-Za-z0-9_-]+"|#[A-Za-z0-9_-]+)\s*\)$/i;

const SVG_SANITIZE_CONFIG = {
  FORBID_ATTR: [
    "href",
    "xlink:href",
    "src",
    "srcset",
    "action",
    "poster",
    "background",
    "formaction",
  ],
  FORBID_TAGS: [
    "a",
    "animate",
    "animateMotion",
    "animateTransform",
    "audio",
    "embed",
    "feImage",
    "foreignObject",
    "form",
    "iframe",
    "image",
    "img",
    "input",
    "mpath",
    "object",
    "script",
    "set",
    "style",
    "use",
    "video",
  ],
  USE_PROFILES: { svg: true, svgFilters: true },
  RETURN_DOM_FRAGMENT: true as const,
};

let coreLoadPromise: Promise<PeleLazyModule> | null = null;
const diagramLoadPromises = new Map<PeleDiagramType, Promise<boolean>>();
let svgPurifier: DOMPurifyInstance | null = null;

function getSvgPurifier(): DOMPurifyInstance | null {
  if (svgPurifier !== null) return svgPurifier;
  if (typeof globalThis.window === "undefined") return null;
  // Isolate from the default DOMPurify singleton used for markdown so SVG classes/styles are preserved.
  const instance = DOMPurify(globalThis.window);
  if (!instance.isSupported) return null;
  svgPurifier = instance;
  return instance;
}

function loadPeleCore(): Promise<PeleLazyModule> {
  if (coreLoadPromise === null) {
    coreLoadPromise = import("pele/lazy").catch((error: unknown) => {
      coreLoadPromise = null;
      throw error;
    });
  }
  return coreLoadPromise;
}

function loadPeleDiagram(pele: PeleLazyModule, type: PeleDiagramType): Promise<boolean> {
  let promise = diagramLoadPromises.get(type);
  if (promise === undefined) {
    promise = pele.load(type).catch((error: unknown) => {
      diagramLoadPromises.delete(type);
      throw error;
    });
    diagramLoadPromises.set(type, promise);
  }
  return promise;
}

export function sanitizeDiagramSvg(svg: string): DocumentFragment {
  const purifier = getSvgPurifier();
  if (purifier === null) {
    throw new Error("SVG sanitizer unavailable in current environment.");
  }
  const fragment = purifier.sanitize(svg, SVG_SANITIZE_CONFIG);
  const stack: Array<Element> = Array.from(fragment.children);
  while (stack.length > 0) {
    const el = stack.pop()!;
    if (el.hasAttribute("class")) {
      const kept = (el.getAttribute("class") ?? "")
        .split(/\s+/u)
        .filter((token) => SAFE_SVG_CLASS_PATTERN.test(token));
      if (kept.length === 0) {
        el.removeAttribute("class");
      } else {
        el.setAttribute("class", kept.join(" "));
      }
    }
    if (el.hasAttribute("style")) {
      const style = el.getAttribute("style") ?? "";
      if (UNSAFE_SVG_STYLE_PATTERN.test(style)) {
        el.removeAttribute("style");
      }
    }
    for (const attrName of SVG_PAINT_REFERENCE_ATTRS) {
      if (el.hasAttribute(attrName)) {
        const attrValue = (el.getAttribute(attrName) ?? "").trim();
        if (
          attrValue.includes("\\") ||
          attrValue.includes("/*") ||
          (SVG_URL_FUNC_PATTERN.test(attrValue) && !SAFE_LOCAL_SVG_URL_PATTERN.test(attrValue))
        ) {
          el.removeAttribute(attrName);
        }
      }
    }
    for (let idx = 0; idx < el.children.length; idx += 1) {
      const child = el.children[idx];
      if (child) stack.push(child);
    }
  }
  return fragment;
}

type MermaidRenderError =
  | { readonly kind: "unrecognized" }
  | { readonly kind: "unsupported"; readonly diagramType: string }
  | { readonly kind: "unknown" }
  | { readonly kind: "raw"; readonly message: string };

function formatRenderError(error: unknown): MermaidRenderError {
  if (error instanceof Error && error.message.trim().length > 0) {
    return { kind: "raw", message: error.message.trim() };
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return { kind: "raw", message: error.trim() };
  }
  return { kind: "unknown" };
}

export const MermaidDiagram = memo(function MermaidDiagram({
  source,
  streaming = false,
}: MermaidDiagramProps) {
  const t = useT("timeline");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const hasValidRenderRef = useRef(false);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [fitToWidth, setFitToWidth] = useState(true);
  const { copied, copy } = useCopyFeedback(1_600);
  const [diagramType, setDiagramType] = useState<string | null>(null);
  const [renderState, setRenderState] = useState<"loading" | "ready" | "error">("loading");
  const [renderError, setRenderError] = useState<MermaidRenderError | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears mounted SVG nodes and pending timers when diagram unmounts
  useEffect(() => {
    return () => {
      if (errorTimerRef.current !== null) {
        clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
      hasValidRenderRef.current = false;
      hostRef.current?.replaceChildren();
    };
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- lazily loads pele and mounts sanitized Mermaid SVG while keeping the last valid diagram visible during streaming edits
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let mounted: PeleMounted | null = null;
    if (errorTimerRef.current !== null) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }

    if (!hasValidRenderRef.current) {
      setRenderState("loading");
      setRenderError(null);
      setDiagramType(null);
      host.replaceChildren();
    }

    const surfaceError = (formatted: MermaidRenderError) => {
      if (streaming) {
        return;
      }
      if (!hasValidRenderRef.current) {
        host.replaceChildren();
        setRenderError(formatted);
        setRenderState("error");
        return;
      }
      errorTimerRef.current = setTimeout(() => {
        errorTimerRef.current = null;
        if (cancelled) return;
        hasValidRenderRef.current = false;
        host.replaceChildren();
        setRenderError(formatted);
        setRenderState("error");
      }, MERMAID_ERROR_SETTLE_MS);
    };

    const render = async () => {
      try {
        const pele = await loadPeleCore();
        if (cancelled) return;

        const detected = pele.detectType(source);
        if (detected === null) {
          surfaceError({ kind: "unrecognized" });
          return;
        }
        const loaded = await loadPeleDiagram(pele, detected);
        if (cancelled) return;
        if (!loaded) {
          surfaceError({ kind: "unsupported", diagramType: detected });
          return;
        }

        const staging = host.ownerDocument.createElement("div");
        let mountError: unknown = null;
        mounted = pele.mount(staging, source, {
          links: false,
          images: false,
          zoom: false,
          responsive: false,
          autoDirection: false,
          outputLimit: MERMAID_OUTPUT_LIMIT_BYTES,
          sanitize: sanitizeDiagramSvg,
          onError: (err) => {
            mountError = err;
          },
        });

        const finalError = mountError ?? mounted.error;
        if (finalError != null) {
          throw finalError;
        }
        if (cancelled) {
          mounted.destroy();
          return;
        }

        host.replaceChildren(...Array.from(staging.childNodes));
        mounted.destroy();
        mounted = null;
        hasValidRenderRef.current = true;
        setDiagramType(detected);
        setRenderError(null);
        setRenderState("ready");
      } catch (error: unknown) {
        mounted?.destroy();
        mounted = null;
        if (cancelled) return;
        surfaceError(formatRenderError(error));
      }
    };
    const timer = streaming ? setTimeout(() => void render(), MERMAID_STREAM_SETTLE_MS) : null;
    if (!streaming) void render();

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      if (errorTimerRef.current !== null) {
        clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
      mounted?.destroy();
    };
  }, [source, streaming]);

  const showingFallbackSource = showSource || renderState === "error";
  const resolvedError =
    renderError === null
      ? null
      : renderError.kind === "unrecognized"
        ? t("Unrecognized Mermaid diagram syntax.")
        : renderError.kind === "unsupported"
          ? t("Unsupported Mermaid diagram type: {type}.", { type: renderError.diagramType })
          : renderError.kind === "unknown"
            ? t("Unable to render Mermaid diagram.")
            : renderError.message;

  return (
    <div
      style={PELE_THEME_STYLE}
      className="my-2.5 overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-code)] shadow-[var(--edge-light)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-3 py-1.5 text-[11px] text-[var(--ink-muted)]">
        <span className="font-mono">mermaid{diagramType ? ` · ${diagramType}` : ""}</span>
        <div className="flex items-center gap-1">
          {renderState === "ready" && !showSource ? (
            <button
              type="button"
              onClick={() => setFitToWidth((prev) => !prev)}
              aria-pressed={!fitToWidth}
              aria-label={fitToWidth ? t("Show diagram at 100% scale") : t("Fit diagram to width")}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] ${
                !fitToWidth
                  ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                  : "text-[var(--ink-secondary)]"
              }`}
            >
              {fitToWidth ? <Maximize2 className="h-3 w-3" /> : <Minimize2 className="h-3 w-3" />}
              {fitToWidth ? "100%" : t("Fit")}
            </button>
          ) : null}
          {renderState !== "error" ? (
            <button
              type="button"
              onClick={() => setShowSource((prev) => !prev)}
              aria-pressed={showSource}
              aria-label={showSource ? t("Show rendered diagram") : t("Show Mermaid source")}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] ${
                showSource
                  ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                  : "text-[var(--ink-secondary)]"
              }`}
            >
              {showSource ? <Eye className="h-3 w-3" /> : <Code2 className="h-3 w-3" />}
              {showSource ? t("Diagram") : t("Source")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => copy(source)}
            aria-label={t("Copy Mermaid source")}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)]"
          >
            {copied ? (
              <Check className="h-3 w-3 text-[var(--status-success)]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {copied ? t("Copied") : t("Copy")}
          </button>
        </div>
      </div>

      {renderState === "error" && resolvedError ? (
        <div
          role="alert"
          className="border-b border-[var(--status-failed)]/35 bg-[var(--surface-canvas)] px-3 py-1.5 text-[11px] text-[var(--status-failed)]"
        >
          {t("Mermaid render failed: {error}", { error: resolvedError })}
        </div>
      ) : null}

      <div
        ref={hostRef}
        data-mermaid-diagram="true"
        className={`overflow-x-auto p-3 [&_svg]:mx-auto [&_svg]:block [&_svg]:h-auto ${
          fitToWidth ? "[&_svg]:max-w-full" : "[&_svg]:max-w-none"
        } ${showingFallbackSource || renderState === "loading" ? "hidden" : ""}`}
      />

      {!showingFallbackSource && renderState === "loading" ? (
        <div className="px-3.5 py-3 text-xs text-[var(--ink-muted)]">
          {t("Rendering diagram...")}
        </div>
      ) : null}

      {showingFallbackSource ? (
        <pre className="m-0 overflow-x-auto border-0 bg-[var(--surface-code)] px-3.5 py-2.5 font-mono text-[13px] leading-[20px] text-[var(--ink-prose)]">
          <code>{source}</code>
        </pre>
      ) : null}
    </div>
  );
});
