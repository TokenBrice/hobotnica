import { memo, useEffect, useRef } from "react";

import {
  formatElapsedDuration,
  registerElapsedElement,
  type ElapsedTimerFormat,
} from "../state/elapsedTimer.ts";

export type { ElapsedTimerFormat };

export interface ElapsedTimerProps {
  readonly startedAtMs: number;
  readonly completedAtMs: number | null;
  readonly format?: "compact" | "detailed" | "quiet" | undefined;
  readonly className?: string | undefined;
}

export const ElapsedTimer = memo(function ElapsedTimer({
  startedAtMs,
  completedAtMs,
  format = "detailed",
  className,
}: ElapsedTimerProps) {
  const spanRef = useRef<HTMLSpanElement | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribes DOM node directly to the shared zero-render elapsed timer registry
  useEffect(() => {
    const element = spanRef.current;
    if (!element) return;
    return registerElapsedElement(element, startedAtMs, completedAtMs, format);
  }, [completedAtMs, format, startedAtMs]);

  const baseClassName = className ? `tabular-nums ${className}` : "tabular-nums font-mono";
  const combinedClassName = format === "quiet" ? `${baseClassName} empty:hidden` : baseClassName;

  return (
    <span ref={spanRef} className={combinedClassName}>
      {formatElapsedDuration(startedAtMs, completedAtMs, undefined, format)}
    </span>
  );
});
