import { useEffect } from "react";
import { useCockpitStore, type CockpitStoreState } from "./cockpitStore.ts";

function focusOrigin(node: HTMLElement | null, state: CockpitStoreState) {
  if (!node) return;
  const owner = state.activeThreadId;
  const pane = owner ?? "draft";
  const paneId = node.closest<HTMLElement>("[data-chat-pane]")?.dataset.chatPane;
  const inPane = paneId === pane;
  if (paneId !== undefined && (!inPane || state.activeLens !== "synapse")) return;
  if (node.closest("[data-needs-you-card], [role=dialog]")) return;
  const composer =
    inPane && node instanceof HTMLTextAreaElement && node.closest("[data-composer-card]")
      ? node
      : null;
  const control = new WeakRef(node);
  const range = composer
    ? ([composer.selectionStart, composer.selectionEnd, composer.selectionDirection] as const)
    : null;
  const length = composer ? composer.value.length : null;
  const topic = node.dataset.topicKey;
  const action = node.dataset.councilFocus;
  const matrix = node.closest(".syn-council") !== null;
  const report = node.dataset.reportSeat ?? node.dataset.councilTask;
  const lens = state.activeLens;
  // Keep no DOM subtree or prompt text alive across a long detour.
  return (s: CockpitStoreState) => {
    if (s.activeThreadId !== owner) return true;
    if (s.activeLens !== lens) return !(lens === "council" && s.compareOrigin !== null);
    const original = control.deref();
    let target = original?.isConnected ? original : null;
    if (!target && inPane) {
      const root = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-pane]")).find(
        (e) => e.dataset.chatPane === pane,
      );
      if (range)
        target = root?.querySelector<HTMLTextAreaElement>("[data-composer-card] textarea") ?? null;
    }
    if (!target && lens === "council" && (topic || action || report)) {
      const panel = document.querySelector("[data-compare-max-columns]");
      if (!panel || (matrix && !panel.querySelector(".syn-council"))) return false;
      const controls = Array.from(
        panel.querySelectorAll<HTMLElement>(
          "[data-topic-key],[data-council-focus],[data-report-seat]",
        ),
      );
      target =
        controls.find((el) =>
          topic ? el.dataset.topicKey === topic : action && el.dataset.councilFocus === action,
        ) ??
        (report ? controls.find((el) => el.dataset.reportSeat === report) : null) ??
        null;
    }
    if (!target) {
      if (range) return !!s.activeThread.error || s.activeThread.unavailable;
      return true;
    }
    if (target.matches(":disabled")) return true;
    if (target.closest('[inert],[hidden],[aria-hidden="true"]')) return false;
    if (inPane && target.closest<HTMLElement>("[data-chat-pane]")?.dataset.chatPane !== pane)
      return false;
    if (lens === "council") target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    target.focus({ preventScroll: true });
    if (range && target instanceof HTMLTextAreaElement && target.value.length === length)
      target.setSelectionRange(...range);
    return document.activeElement === target;
  };
}

/** The return point can outlive both the modal which interrupted us and a lazy origin pane. */
export function useInterruptedFocus() {
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restore native focus and selection only after the interrupted view mounts
  useEffect(() => {
    let last: WeakRef<HTMLElement> | undefined;
    let saved: ReturnType<typeof focusOrigin>;
    let observer: MutationObserver | null = null;
    let generation = 0;
    const cancel = () => {
      generation++;
      observer?.disconnect();
      observer = null;
    };
    const remember = (event: FocusEvent) => {
      const el = event.target;
      if (
        el instanceof HTMLElement &&
        el.closest(
          "[data-chat-pane],[data-compare-max-columns],[data-synapse-execution-stage], [data-slot=constellation-radar]",
        )
      )
        last = new WeakRef(el);
    };
    const unsubscribe = useCockpitStore.subscribe((next, previous) => {
      if (
        next.authStatus !== previous.authStatus ||
        next.activeThreadId !== previous.activeThreadId
      ) {
        last = undefined;
        cancel();
      }
      if (next.attentionReturnPoint && !previous.attentionReturnPoint) {
        cancel();
        const node = last?.deref();
        saved = focusOrigin(node?.isConnected ? node : null, previous);
      }
      if (previous.attentionReturnPoint && !next.attentionReturnPoint) {
        const restore = saved;
        saved = undefined;
        if (!restore || next.attentionReturnSerial <= previous.attentionReturnSerial) return;
        const version = ++generation;
        // The origin can first render a loading placeholder and hydrate its own snapshot later.
        queueMicrotask(() => {
          if (generation !== version) return;
          const tryFocus = () => {
            const state = useCockpitStore.getState();
            if (state.authStatus !== "authenticated" || restore(state)) cancel();
          };
          observer = new MutationObserver(tryFocus);
          observer.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["inert", "style"],
          });
          tryFocus();
        });
      }
    });
    document.addEventListener("focusin", remember);
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", cancel, true);
    return () => {
      unsubscribe();
      cancel();
      document.removeEventListener("focusin", remember);
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", cancel, true);
    };
  }, []);
}
