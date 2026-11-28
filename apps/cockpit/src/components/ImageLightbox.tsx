import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";

import type { LightboxImage } from "../state/cockpitHelpers.ts";

export interface ImageLightboxProps {
  readonly images: ReadonlyArray<LightboxImage>;
  readonly initialIndex: number;
  readonly onClose: () => void;
  readonly onOpenInEditor?: (sourcePath: string) => void;
}

export function ImageLightbox({
  images,
  initialIndex,
  onClose,
  onOpenInEditor,
}: ImageLightboxProps) {
  const [index, setIndex] = useState(() =>
    Math.min(Math.max(0, initialIndex), Math.max(0, images.length - 1)),
  );
  const [actualSize, setActualSize] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Escape and arrow keys on window while lightbox modal is open
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "ArrowLeft" && images.length > 1) {
        event.preventDefault();
        setIndex((prev) => (prev - 1 + images.length) % images.length);
      } else if (event.key === "ArrowRight" && images.length > 1) {
        event.preventDefault();
        setIndex((prev) => (prev + 1) % images.length);
      }
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown);
    };
  }, [images.length, onClose]);

  const current = images[index];
  if (!current) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={current.name}
      className="fixed inset-0 z-50 flex flex-col bg-[#0B0E14]/92"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-4 py-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-[var(--ink-primary)]">{current.name}</span>
          {images.length > 1 ? (
            <span className="tabular-nums font-mono text-[11px] text-[var(--ink-muted)]">
              {index + 1} / {images.length}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setActualSize((prev) => !prev)}
            aria-label={actualSize ? "Fit image to screen" : "Show image at full size"}
            className="inline-flex cursor-pointer items-center gap-1 rounded-xs border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            {actualSize ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
            {actualSize ? "Fit" : "100%"}
          </button>
          <a
            href={current.src}
            download={current.name}
            className="inline-flex items-center gap-1 rounded-xs border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            <Download className="h-3 w-3" />
            Download
          </a>
          {current.sourcePath && onOpenInEditor ? (
            <button
              type="button"
              onClick={() => onOpenInEditor(current.sourcePath!)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-xs border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            >
              <ExternalLink className="h-3 w-3" />
              Open in editor
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close image preview"
            className="inline-flex cursor-pointer items-center rounded-xs border border-[var(--hairline-strong)] bg-[var(--surface-panel)] p-1 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto scrollbar-gutter-both p-6"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        {images.length > 1 ? (
          <button
            type="button"
            onClick={() => setIndex((prev) => (prev - 1 + images.length) % images.length)}
            aria-label="Previous image"
            className="fixed left-4 top-1/2 -translate-y-1/2 cursor-pointer rounded-sm border border-[var(--hairline-strong)] bg-[var(--surface-panel)] p-2 text-[var(--ink-primary)] hover:bg-[var(--surface-elevated)]"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        ) : null}

        <img
          src={current.src}
          alt={current.name}
          className={
            actualSize
              ? "max-w-none rounded-sm border border-[var(--hairline-strong)] bg-[var(--surface-canvas)]"
              : "max-h-full max-w-full rounded-sm border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] object-contain"
          }
        />

        {images.length > 1 ? (
          <button
            type="button"
            onClick={() => setIndex((prev) => (prev + 1) % images.length)}
            aria-label="Next image"
            className="fixed right-4 top-1/2 -translate-y-1/2 cursor-pointer rounded-sm border border-[var(--hairline-strong)] bg-[var(--surface-panel)] p-2 text-[var(--ink-primary)] hover:bg-[var(--surface-elevated)]"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
