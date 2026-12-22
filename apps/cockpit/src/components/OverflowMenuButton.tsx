import { MoreHorizontal } from "lucide-react";
import { useRef, useState } from "react";

import {
  openContextMenu,
  useIsContextMenuOpen,
  type ContextMenuItem,
  type ContextMenuPayload,
} from "../state/contextMenu.ts";

/** A "more actions" trigger that lists its items in the shared context menu. */
export function OverflowMenuButton({
  label,
  menuLabel,
  items,
  className,
}: {
  readonly label: string;
  readonly menuLabel: string;
  readonly items: ReadonlyArray<ContextMenuItem>;
  readonly className: string;
}) {
  const [payload, setPayload] = useState<ContextMenuPayload | null>(null);
  const open = useIsContextMenuOpen((current) => current === payload);
  const wasOpenOnPressRef = useRef(false);

  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      onPointerDown={() => {
        wasOpenOnPressRef.current = open;
      }}
      onPointerCancel={() => {
        wasOpenOnPressRef.current = false;
      }}
      onClick={(event) => {
        event.stopPropagation();
        const wasOpenOnPress = wasOpenOnPressRef.current;
        wasOpenOnPressRef.current = false;
        // The menu's outside-press handler already closed it; a second press must not reopen.
        // Keyboard activation (detail 0) never follows that press, so it always opens.
        if (event.detail !== 0 && wasOpenOnPress) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const next: ContextMenuPayload = { kind: "custom", label: menuLabel, items };
        setPayload(next);
        openContextMenu(rect.right, rect.bottom + 4, next, {
          returnFocusTo: event.currentTarget,
          align: "end",
        });
      }}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] hover:text-[var(--ink-primary)] ${className} ${
        open ? "bg-[var(--surface-active)] text-[var(--ink-primary)]" : "text-[var(--ink-muted)]"
      }`}
    >
      <MoreHorizontal className="h-3.5 w-3.5" />
    </button>
  );
}
