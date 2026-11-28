import { CheckCircle2, Circle, CircleDot, SkipForward, XCircle } from "lucide-react";

export type PlanStepVisualStatus = "pending" | "running" | "completed" | "skipped" | "failed";

export interface PlanStepIconProps {
  readonly status: PlanStepVisualStatus;
  readonly className?: string | undefined;
}

export function PlanStepIcon({ status, className }: PlanStepIconProps) {
  const baseClass = className ? `h-3 w-3 shrink-0 ${className}` : "h-3 w-3 shrink-0";
  switch (status) {
    case "completed":
      return (
        <CheckCircle2 aria-hidden="true" className={`${baseClass} text-[var(--status-success)]`} />
      );
    case "running":
      return (
        <CircleDot aria-hidden="true" className={`${baseClass} text-[var(--status-working)]`} />
      );
    case "failed":
      return <XCircle aria-hidden="true" className={`${baseClass} text-[var(--status-failed)]`} />;
    case "skipped":
      return <SkipForward aria-hidden="true" className={`${baseClass} text-[var(--ink-muted)]`} />;
    case "pending":
      return <Circle aria-hidden="true" className={`${baseClass} text-[var(--ink-faint)]`} />;
  }
}
