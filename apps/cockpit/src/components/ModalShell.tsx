import type { KeyboardEvent, ReactNode, Ref } from "react";

/** Centered modal dialog over the scrim; a mousedown on the scrim itself dismisses it. */
export function ModalShell({
  label,
  dialogRef,
  onDismiss,
  onKeyDown,
  focusable = false,
  className,
  children,
}: {
  readonly label: string;
  readonly dialogRef?: Ref<HTMLDivElement>;
  readonly onDismiss: () => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  /** Lets the dialog itself take focus when nothing inside it should. */
  readonly focusable?: boolean;
  /** Sizing and layout of the dialog panel. */
  readonly className: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onDismiss();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={focusable ? -1 : undefined}
        onKeyDown={onKeyDown}
        className={`${className} rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)]${
          focusable ? " focus:outline-none" : ""
        }`}
      >
        {children}
      </div>
    </div>
  );
}
