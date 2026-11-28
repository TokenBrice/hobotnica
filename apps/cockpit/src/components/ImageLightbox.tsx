import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { LightboxImage } from "../state/cockpitHelpers.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";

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
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useRestoreFocus(true, closeButtonRef);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Escape, Tab focus trap, and arrow keys on window while lightbox modal is open
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "Tab") {
        handleModalFocusTrap(event, dialogRef.current);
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
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={current.name}
      tabIndex={-1}
      className="fixed inset-0 z-[var(--z-modal)] flex flex-col bg-[var(--surface-scrim)] focus:outline-none"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-4 py-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-[var(--ink-primary)]">{current.name}</span>
          {images.length > 1 ? (
            <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
              {index + 1} / {images.length}
            </span>
          ) : null}
          {current.sourcePath ? (
            <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
              {current.sourcePath}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setActualSize((prev) => !prev)}
            aria-label={actualSize ? "Fit image to screen" : "Show image at full size"}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2 py-1 text-2xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            {actualSize ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
            {actualSize ? "Fit" : "100%"}
          </button>
          <a
            href={current.src}
            download={current.name}
            className="inline-flex items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2 py-1 text-2xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            <Download className="h-3 w-3" />
            Download
          </a>
          {current.sourcePath && onOpenInEditor ? (
            <button
              type="button"
              onClick={() => onOpenInEditor(current.sourcePath!)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2 py-1 text-2xs text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
            >
              <ExternalLink className="h-3 w-3" />
              Open in editor
            </button>
          ) : null}
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close image preview"
            className="inline-flex cursor-pointer items-center rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] p-1 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div
        className="relative flex min-h-0 flex-1 overflow-auto scrollbar-gutter-both p-6"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        {images.length > 1 ? (
          <button
            type="button"
            onClick={() => setIndex((prev) => (prev - 1 + images.length) % images.length)}
            aria-label="Previous image"
            className="fixed left-4 top-1/2 -translate-y-1/2 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] p-2 text-[var(--ink-primary)] hover:bg-[var(--surface-elevated)]"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        ) : null}

        <img
          src={current.src}
          alt={current.name}
          onClick={() => setActualSize((prev) => !prev)}
          className={
            actualSize
              ? "m-auto max-w-none cursor-zoom-out rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)]"
              : "m-auto max-h-full max-w-full cursor-zoom-in rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] object-contain"
          }
        />

        {images.length > 1 ? (
          <button
            type="button"
            onClick={() => setIndex((prev) => (prev + 1) % images.length)}
            aria-label="Next image"
            className="fixed right-4 top-1/2 -translate-y-1/2 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] p-2 text-[var(--ink-primary)] hover:bg-[var(--surface-elevated)]"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
