// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Playwright callbacks run outside the Effect runtime.

import {
  type PreviewAutomationClickInput,
  type PreviewAutomationDragInput,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationFillInput,
  type PreviewAutomationHoverInput,
  type PreviewAutomationPressInput,
  type PreviewAutomationScrollInput,
  type PreviewAutomationSelectInput,
  type PreviewAutomationSelectResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationTypeInput,
  type PreviewAutomationUploadInput,
  type PreviewAutomationWaitForInput,
} from "@hobotnica/contracts";
import { constVoid } from "effect/Function";
import * as Schema from "effect/Schema";
import type { CDPSession, Frame, Locator, Page } from "playwright-core";
import * as NodeUtil from "node:util";
import {
  ServerBrowserOperationError,
  answered,
  catchUp,
  consoleText,
  invalidateRefs,
  runSnapshot,
  type SnapshotInput,
  targetLocator,
  withoutDataPayload,
  withoutDiagnosticDataPayload,
} from "./serverBrowserSnapshot.ts";
import { BrowserControlInterrupted, type SessionControl } from "./SessionControl.ts";

export {
  ServerBrowserOperationError,
  catchUp,
  consoleText,
  invalidateRefs,
  withoutDataPayload,
  withoutDiagnosticDataPayload,
};

const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);

const MAX_EVALUATION_BYTES = 64_000;
// Two attempts must fit in a snapshot's 10-second deadline.
const SCREENSHOT_TIMEOUT_MS = 3_000;
const WAIT_POLL_MS = 100;
const FRAME_TEXT_PROBE_MS = 500;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;

const isServerBrowserOperationError = Schema.is(ServerBrowserOperationError);

export const toOperationError = (
  cause: unknown,
  timeoutMs?: number,
): ServerBrowserOperationError => {
  if (isBrowserControlInterrupted(cause))
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationControlInterruptedError",
      message: cause.message,
      detail: cause.reason,
    });
  if (isServerBrowserOperationError(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split("\n")[0] ?? message;
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: withActionabilityReason(firstLine, cause),
      detail: timeoutMs === undefined ? undefined : { timeoutMs },
    });
  }
  if (/while parsing selector|Unknown engine|Unexpected token/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationInvalidSelectorError",
      message: firstLine,
    });
  }
  if (/not an <input>|not editable|not an editable/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: firstLine,
    });
  }
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: firstLine,
  });
};

/** Playwright puts why an element was not actionable in its call log, below the first line. */
const withActionabilityReason = (message: string, cause: Error) => {
  // Call logs can include page text, markup and URLs. Only pass through known wait states.
  const lines = NodeUtil.stripVTControlCharacters(cause.message).split("\n");
  for (const entry of lines.reverse()) {
    const line = entry.trim().replace(/^(?:-|\d+ ×) /, "");
    if (line.endsWith(" intercepts pointer events")) {
      return `${message} Playwright last saw: another element intercepts pointer events.`;
    }
    if (
      /^element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport)$/.test(
        line,
      ) ||
      line === "waiting for scheduled navigations to finish" ||
      line === "element was detached from the DOM, retrying"
    ) {
      return `${message} Playwright last saw: ${line}.`;
    }
    if (line.startsWith("locator resolved to ")) break;
    if (line.startsWith("waiting for locator(")) {
      return `${message} Playwright was waiting for the locator to match.`;
    }
  }
  return message;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const TARGET_COUNT_MS = 250;

// Locator.scrollIntoViewIfNeeded resolves its node once and fails when the page replaces it; the
// input actions after it re-resolve, so the scroll does too, within the same timeout.
const DETACHED = /^locator\.scrollIntoViewIfNeeded: Element is not attached to the DOM(?:\n|$)/;

const scrollIntoView = async (locator: Locator, timeout: number) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await locator.scrollIntoViewIfNeeded({ timeout: Math.max(1, deadline - Date.now()) });
    } catch (cause) {
      if (!(cause instanceof Error && DETACHED.test(cause.message)) || Date.now() >= deadline) {
        throw cause;
      }
    }
  }
};

const targetPoint = async (
  page: Page,
  locator: Locator | null,
  input: { readonly x?: number | undefined; readonly y?: number | undefined },
  timeout: () => number,
) => {
  if (locator === null) return { x: input.x ?? 0, y: input.y ?? 0 };
  await scrollIntoView(locator, timeout());
  const box = await locator.boundingBox({ timeout: timeout() });
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const viewport = page.viewportSize();
  return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
};

export const jpegSize = (base64: string) => {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8)
    throw new Error("Invalid JPEG screenshot.");
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) throw new Error("Invalid JPEG screenshot.");
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) break;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width && height) return { width, height };
      break;
    }
    offset += length;
  }
  throw new Error("Invalid JPEG screenshot.");
};

// Keep clips at scale 1. Chromium can mirror the top-left of the page when downscaling.
export const captureViewport = async (
  cdp: CDPSession,
  options: {
    readonly format: "png" | "jpeg";
    readonly quality?: number;
    readonly clip?: { readonly width: number; readonly height: number };
  },
) => {
  const capture = cdp.send("Page.captureScreenshot", {
    format: options.format,
    ...(options.quality === undefined ? {} : { quality: options.quality }),
    ...(options.clip === undefined
      ? {}
      : { clip: { x: 0, y: 0, scale: 1, ...options.clip }, captureBeyondViewport: true }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message: "The browser is not producing screenshot frames. Try the snapshot again.",
          }),
        ),
      SCREENSHOT_TIMEOUT_MS,
    );
  });
  // A CDP capture can stay pending forever.
  const { data } = await Promise.race([capture, expired]).finally(() => clearTimeout(timer));
  return data;
};

const snapshotCaptureOps = { captureViewport, jpegSize } as const;

export const snapshot = (input: SnapshotInput) =>
  runSnapshot(input, false, snapshotCaptureOps) as Promise<PreviewAutomationSnapshot>;

export const snapshotMetadata = (input: SnapshotInput) =>
  runSnapshot(input, true, snapshotCaptureOps) as Promise<PreviewAutomationSnapshotMetadata>;

export const dialogPending = () =>
  new BrowserControlInterrupted({
    message: "A browser dialog is pending. Read preview_status and use preview_dialog first.",
    reason: "dialogPending",
  });

/** Listen before dispatch. The operation can stay blocked until the caller answers the dialog. */
export const orDialog = async <A, B>(
  page: Page,
  work: () => Promise<A>,
  onDialog: () => B,
  control?: SessionControl,
): Promise<A | B> => {
  const dialog = Symbol("dialog");
  const { promise, resolve } = Promise.withResolvers<typeof dialog>();
  const listener = () => resolve(dialog);
  page.once("dialog", listener);
  try {
    const pending = work();
    const result = await Promise.race([promise, pending]);
    if (result !== dialog) return result;
    // Returning a dialog to the caller does not cancel Playwright's pending mutation.
    control?.track(pending);
    return onDialog();
  } finally {
    page.off("dialog", listener);
  }
};

export const click = async (
  page: Page,
  input: PreviewAutomationClickInput,
  control?: SessionControl,
): Promise<{ readonly x: number; readonly y: number }> => {
  // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input);
  try {
    return await clickTarget(page, locator, input, remaining, control);
  } catch (cause) {
    throw locator === null ? cause : await namedTargetTimeout("click", locator, cause);
  }
};

// A count after the timeout cannot establish dispatch. A click can time out waiting for navigation.
const namedTargetTimeout = async (action: "click" | "hover", locator: Locator, cause: unknown) => {
  if (!(cause instanceof Error && cause.name === "TimeoutError")) return cause;
  // The host's reply must still beat the broker's short grace after the operation timeout.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const matches = await Promise.race([
    locator.count().catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TARGET_COUNT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const warning =
    action === "click" ? "The click may have happened. Check the page before retrying. " : "";
  const reason =
    matches === undefined
      ? "The number of matches after the timeout is unknown."
      : matches === 0
        ? "No elements matched after the timeout. Take a fresh snapshot and use its locator."
        : `After the timeout, ${matches} element${matches === 1 ? "" : "s"} matched.`;
  const message = withActionabilityReason(warning + reason, cause);
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message,
    detail: { reason: message },
    cause,
  });
};

const clickTarget = async (
  page: Page,
  locator: Locator | null,
  input: PreviewAutomationClickInput,
  timeout: () => number,
  control?: SessionControl,
) => {
  const point = await targetPoint(page, locator, input, timeout);
  const options = { button: input.button ?? "left", clickCount: input.clickCount ?? 1 } as const;
  await orDialog(
    page,
    () =>
      locator === null
        ? page.mouse.click(point.x, point.y, options)
        : locator.click({ ...options, timeout: timeout() }),
    constVoid,
    control,
  );
  return point;
};

type FocusCandidate = EventTarget & {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  readonly parentElement?: FocusCandidate | null;
  readonly shadowRoot?: { readonly activeElement: FocusCandidate | null } | null;
  readonly focus?: () => void;
  readonly ownerDocument?: {
    readonly defaultView?: {
      getSelection?: () => {
        readonly rangeCount: number;
        readonly anchorNode: unknown;
        removeAllRanges: () => void;
        addRange: (range: unknown) => void;
      } | null;
    } | null;
    createRange?: () => {
      selectNodeContents: (node: unknown) => void;
      collapse: (toStart: boolean) => void;
    };
  } | null;
  closest(selector: string): { readonly control?: FocusCandidate | null } | null;
  getRootNode(): { readonly activeElement?: FocusCandidate | null };
  contains(other: FocusCandidate): boolean;
};

// Serialized into the page's main world, so it must not reference module scope.
const textTarget = (target: FocusCandidate | null, fill = false) => {
  const editingHost = (node: FocusCandidate): FocusCandidate => {
    let host = node;
    while (host.parentElement?.isContentEditable) host = host.parentElement;
    return host;
  };
  // Resolve labels before fill, whose input event can move focus to another field.
  if (target && fill) {
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      return target;
    return target.closest("label")?.control ?? target;
  }
  let element =
    target ??
    (globalThis as unknown as { document: { activeElement: FocusCandidate | null } }).document
      .activeElement;
  if (target === null) {
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    // Untargeted typing cannot verify a field inside an editable frame from the top document.
    if (element && ["IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED"].includes(element.tagName))
      return null;
  }
  if (element == null) return null;
  // Require an enabled, focused text target to avoid losing input or sending it to the previous field.
  const nonText = [
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ];
  const textControl =
    element.tagName === "TEXTAREA" ||
    (element.tagName === "INPUT" && !nonText.includes(element.type ?? "text"));
  if (!(textControl || element.isContentEditable)) return null;
  const host = textControl ? element : editingHost(element);
  if (host.disabled || host.readOnly) return null;
  host.focus?.();
  const active = host.getRootNode().activeElement;
  if (active == null || !(active === host || host.contains(active))) return null;
  if (textControl) return active;
  const caretScope = target ?? host;
  const doc = host.ownerDocument;
  const selection = doc?.defaultView?.getSelection?.();
  if (
    selection &&
    doc?.createRange &&
    (selection.rangeCount === 0 ||
      !(selection.anchorNode && caretScope.contains(selection.anchorNode as FocusCandidate)))
  ) {
    const range = doc.createRange();
    range.selectNodeContents(caretScope);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return active;
};

// Playwright's own timeout covers finding the element, not a page that stops answering the evaluation.
function pageAnswer<A>(answer: () => Promise<A>, timeout: number, detail?: string): Promise<A>;
function pageAnswer<A>(
  answer: () => Promise<A>,
  timeout: number,
  detail: string | undefined,
  dialogPage: Page,
  control?: SessionControl,
): Promise<A | void>;
async function pageAnswer<A>(
  answer: () => Promise<A>,
  timeout: number,
  detail = ". Check the field before retrying",
  dialogPage?: Page,
  control?: SessionControl,
): Promise<A | void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `The page did not answer within ${timeout}ms${detail}.`,
            detail: { timeoutMs: timeout },
          }),
        ),
      timeout,
    );
  });
  const work = () => Promise.race([answer(), expired]);
  try {
    return await (dialogPage ? orDialog(dialogPage, work, constVoid, control) : work());
  } finally {
    clearTimeout(timer);
  }
}

// Chromium can redirect a key between keydown and beforeinput. On blur, block
// that edit in the page and notify the sender without polling across processes.
const guardTyping = (target: FocusCandidate | null, timeout: number) => {
  // fill selects the requested subtree, but the editing host receives focus.
  let field = target;
  if (field?.isContentEditable && field.tagName !== "INPUT" && field.tagName !== "TEXTAREA") {
    while (field.parentElement?.isContentEditable) field = field.parentElement;
  }
  const events = new AbortController();
  const signal = AbortSignal.any([events.signal, AbortSignal.timeout(timeout)]);
  const lost = Promise.withResolvers<void>();
  const view = globalThis as unknown as EventTarget;
  let blocked = false;
  let blurred = false;
  const editable = () => !blurred && field != null && !field.disabled && !field.readOnly;
  const preventRedirect = (event: Event) => {
    if (!event.isTrusted || editable()) return;
    blocked = true;
    event.preventDefault();
    event.stopImmediatePropagation();
    lost.resolve();
  };
  const options = { capture: true, signal };
  // Only watch for edits once fill has focused the target. Other inputs may
  // still be in use while Playwright waits for the field to become actionable.
  const arm = () => {
    view.addEventListener("keydown", preventRedirect, options);
    // A keydown that removes the field drops its character without a beforeinput.
    view.addEventListener("keypress", preventRedirect, options);
    view.addEventListener("beforeinput", preventRedirect, options);
    field?.addEventListener(
      "blur",
      () => {
        blurred = true;
        lost.resolve();
      },
      { ...options, once: true },
    );
  };
  const focused = () => field != null && field.getRootNode().activeElement === field;
  if (focused()) arm();
  else field?.addEventListener("focus", arm, { ...options, once: true });
  signal.addEventListener("abort", () => lost.resolve(), { once: true });
  return {
    lost: lost.promise,
    ready: () => !blocked && !signal.aborted && editable() && focused(),
    stop: () => {
      events.abort();
      return blocked;
    },
  };
};

export const fill = (page: Page, input: PreviewAutomationFillInput, control?: SessionControl) => {
  const locator = targetLocator(page, input)!;
  return orDialog(
    page,
    () => locator.fill(input.text, { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS }),
    constVoid,
    control,
  );
};

export const type = (page: Page, input: PreviewAutomationTypeInput, control?: SessionControl) => {
  // A dialog can suspend the current key. Never resume sending keys after answering it.
  const cancel = new AbortController();
  const progress: TypingProgress = { dispatched: 0, complete: false };
  return orDialog(
    page,
    () => typeIntoField(page, input, cancel.signal, progress),
    () => {
      cancel.abort();
      if (progress.complete) return;
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `A browser dialog interrupted typing. Use preview_dialog first. ${sentText(progress.dispatched, input)}`,
      });
    },
    control,
  );
};

/** `dispatched` counts the key a dialog suspends: the page has already received it. */
interface TypingProgress {
  dispatched: number;
  /** The last input of the request was dispatched, so a dialog can no longer cut it short. */
  complete: boolean;
}

const sentText = (sent: number, input: PreviewAutomationTypeInput) =>
  `Sent ${sent} of ${input.text.length} UTF-16 code units. Check the field before retrying.`;

const typeIntoField = async (
  page: Page,
  input: PreviewAutomationTypeInput,
  signal: AbortSignal,
  dialogProgress: TypingProgress,
) => {
  // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(1, Math.floor(deadline - performance.now()));
  const locator = targetLocator(page, input);
  const timeout = remaining();
  // A `*:focus` locator needs Playwright's utility world, which some desktop tabs never get.
  await using field = await pageAnswer(
    () =>
      locator === null
        ? page.evaluateHandle(textTarget, null)
        : locator.evaluateHandle(textTarget, input.clear, { timeout }),
    timeout,
  );
  const element = field.asElement();
  if (!element) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "The target is not an enabled text field, so no text was typed.",
    });
  }
  if (input.clear && locator !== null) {
    // Pickers and sliders take a value such as 2026-01-31 only from fill, and some reject an empty one.
    const valueOnly = await pageAnswer(
      () =>
        field.evaluate(
          (el) =>
            el?.tagName === "INPUT" &&
            ["color", "date", "datetime-local", "month", "range", "time", "week"].includes(
              el.type ?? "",
            ),
        ),
      remaining(),
    );
    if (valueOnly) {
      signal.throwIfAborted();
      dialogProgress.complete = true;
      await element.fill(input.text, { timeout: remaining() });
      return;
    }
  }

  const guardTimeout = remaining();
  await using guard = await pageAnswer(
    () => field.evaluateHandle(guardTyping, guardTimeout),
    guardTimeout,
  );
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  void guard.evaluate((g) => g.lost).then(interrupt, interrupt);
  let sent = 0;
  const progress = () => sentText(sent, input);
  const lostFocus = () =>
    new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: `The target lost focus. ${progress()}`,
    });
  const checkDeadline = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message: progress(),
        detail: { timeoutMs, reason: progress() },
      });
    }
  };
  const requireFocus = async () => {
    checkDeadline();
    const ready = await pageAnswer(() => guard.evaluate((g) => g.ready()), remaining());
    checkDeadline();
    if (!ready) throw lostFocus();
  };

  const stop = () => guard.evaluate((g) => g.stop());
  try {
    if (input.clear && locator !== null) {
      checkDeadline();
      dialogProgress.complete = input.text === "";
      await element.fill("", { timeout: remaining() });
    } else if (input.clear) {
      await requireFocus();
      await page.keyboard.press("ControlOrMeta+A");
      await requireFocus();
      dialogProgress.complete = input.text === "";
      await page.keyboard.press("Delete");
    }

    // A single keyboard.type call cannot be cancelled when focus leaves the frame.
    // Line breaks stay text because Enter could submit a form.
    for (const [key] of input.text.matchAll(/[\r\n]+|./gsu)) {
      // A document cannot intercept events routed to a different frame.
      if (sent === 0 || page.frames().length > 1) await requireFocus();
      else checkDeadline();
      if (interrupted) throw lostFocus();
      dialogProgress.dispatched = sent + key.length;
      dialogProgress.complete = dialogProgress.dispatched === input.text.length;
      if (key[0] === "\r" || key[0] === "\n") await page.keyboard.insertText(key);
      else await page.keyboard.type(key);
      sent += key.length;
    }
  } catch (cause) {
    // Preserve the original error even if the deadline passed or the page navigated.
    await pageAnswer(stop, 100).catch(() => undefined);
    throw cause;
  }
  if (await pageAnswer(stop, remaining())) throw lostFocus();
};

export const hover = async (page: Page, input: PreviewAutomationHoverInput) => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const locator = targetLocator(page, input);
  try {
    await targetPoint(page, locator, input, remaining);
    if (locator === null) {
      await page.mouse.move(input.x ?? 0, input.y ?? 0);
      return;
    }
    await locator.hover({ timeout: remaining() });
  } catch (cause) {
    throw locator === null ? cause : await namedTargetTimeout("hover", locator, cause);
  }
};

export const select = async (
  page: Page,
  input: PreviewAutomationSelectInput,
  control?: SessionControl,
): Promise<PreviewAutomationSelectResult | undefined> => {
  const locator = targetLocator(page, input)!;
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeout;
  const timedOutError = () =>
    new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: `Select timed out after ${timeout}ms.`,
      detail: { timeoutMs: timeout },
    });
  const evalBudget = deadline - Date.now();
  if (evalBudget <= 0) throw timedOutError();
  let evalTimer: ReturnType<typeof setTimeout> | undefined;
  const options = await orDialog(
    page,
    () =>
      Promise.race([
        locator.evaluate(
          (element) =>
            element.tagName === "SELECT"
              ? Array.from(
                  (element as unknown as { options: ArrayLike<{ value: string; label: string }> })
                    .options,
                  ({ value, label }) => ({ value, label }),
                )
              : null,
          undefined,
          { timeout: evalBudget },
        ),
        new Promise<never>((_resolve, reject) => {
          evalTimer = setTimeout(() => reject(timedOutError()), evalBudget);
        }),
      ]),
    () => {
      throw dialogPending();
    },
  ).finally(() => {
    if (evalTimer !== undefined) clearTimeout(evalTimer);
  });
  if (options === null)
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "This element is not a <select>. Click a custom dropdown, then click its option.",
    });
  // A label match passes value and label: options can share a value, and Playwright matches labels
  // whitespace-normalized, so either alone can pick an earlier option.
  const choices = input.values.map((entry) => {
    if (options.some((option) => option.value === entry)) return { value: entry };
    const option =
      options.find((option) => option.label === entry) ??
      options.find((option) => option.label.trim() === entry.trim());
    return option && { value: option.value, label: option.label };
  });
  const resolved = choices.filter((choice) => choice !== undefined);
  // Playwright takes all strings or all objects, so an option not loaded yet sends resolved ones as values.
  const selectBudget = deadline - Date.now();
  if (selectBudget <= 0) throw timedOutError();
  const selected = await orDialog(
    page,
    () =>
      locator.selectOption(
        resolved.length === choices.length
          ? resolved
          : choices.map((choice, index) => choice?.value ?? input.values[index]!),
        { timeout: selectBudget },
      ),
    () => undefined,
    control,
  );
  return selected && { selected };
};

export const drag = async (page: Page, input: PreviewAutomationDragInput) => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const source = targetLocator(page, { locator: input.source })!;
  const target = targetLocator(page, { locator: input.target })!;
  await targetPoint(page, source, {}, remaining);
  // Observe drag rejection immediately; an unhandled rejection during cursor movement exits the server.
  // Chromium delivers a single move before dragstart; steps give the page mousemoves during the drag.
  const dragFailure = source.dragTo(target, { timeout: remaining(), steps: 5 }).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  // The reply also waits for the drop target to have a box.
  await target.boundingBox({ timeout: remaining() }).catch(() => null);
  const failure = await dragFailure;
  if (failure) throw failure.error;
};

export const setInputFiles = async (
  page: Page,
  input: Omit<PreviewAutomationUploadInput, "paths">,
  files: Array<{ name: string; mimeType: string; buffer: Buffer }>,
) => {
  const locator = targetLocator(page, input);
  if (locator === null) return false;
  await locator.setInputFiles(files, { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return true;
};

export const press = async (
  page: Page,
  input: PreviewAutomationPressInput,
  timeout: number,
  control?: SessionControl,
) => {
  await pageAnswer(
    () => page.keyboard.press([...(input.modifiers ?? []), input.key].join("+")),
    timeout,
    ", but the key may have been pressed",
    page,
    control,
  );
};

export const scroll = async (page: Page, input: PreviewAutomationScrollInput, timeout: number) => {
  const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
  const locator = targetLocator(page, input);
  // Page-side code is passed as source: the server compiles without DOM types.
  const answer = () =>
    locator === null
      ? page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`)
      : locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta, { timeout });
  await pageAnswer(answer, timeout, " while scrolling");
};

const UNRESPONSIVE_SCRIPT_PROBE_MS = 1_000;

/**
 * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
 * Call before starting the navigation: Chrome does not deliver a terminate once one is pending.
 */
export const stopUnresponsiveScript = async (page: Page, cdp: CDPSession, budgetMs = Infinity) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(budgetMs, UNRESPONSIVE_SCRIPT_PROBE_MS));
  });
  const responsive = await orDialog(
    page,
    () => {
      const answered = cdp.send("Runtime.evaluate", { expression: "0" }).then(
        () => true,
        () => true,
      );
      return Promise.race([answered, expired]);
    },
    () => true,
  ).finally(() => clearTimeout(timer));
  // Not awaited: a renderer blocked on something other than script may never acknowledge it.
  if (!responsive) void cdp.send("Runtime.terminateExecution").catch(constVoid);
};

/** Terminate expired page scripts so a hung expression cannot block the tab's control queue. */
export const evaluate = async (
  page: Page,
  cdp: CDPSession,
  input: PreviewAutomationEvaluateInput,
  timeoutMs: number,
  control?: SessionControl,
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandoned = false;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      // Stops a busy script; an awaited promise is abandoned and settles unread.
      void cdp.send("Runtime.terminateExecution").catch(constVoid);
      reject(
        new ServerBrowserOperationError({
          tag: "PreviewAutomationTimeoutError",
          message: `Evaluation did not finish within ${timeoutMs}ms and was stopped.`,
        }),
      );
    }, timeoutMs);
  });
  const params = {
    expression: input.expression,
    awaitPromise: input.awaitPromise ?? true,
    returnByValue: true,
  };
  const runEvaluation = async (options: typeof params & { replMode?: true }) => {
    const response = await cdp.send("Runtime.evaluate", options);
    // Chromium can return handles for thrown objects even with returnByValue.
    // Release them on arrival, including replies that arrive after the deadline.
    const handles = new Set([
      response.result.objectId,
      response.exceptionDetails?.exception?.objectId,
    ]);
    for (const objectId of handles) {
      if (objectId !== undefined)
        void cdp.send("Runtime.releaseObject", { objectId }).catch(constVoid);
    }
    return response;
  };
  // The devtools console's replMode allows top-level await but returns a trailing promise unawaited,
  // so it only retries what the page's parser rejected. A parse error has a scriptId but no stack and
  // ran nothing; a browser-internal rejection has neither.
  const evaluation = () =>
    runEvaluation(params).then((classic) => {
      const failure = classic.exceptionDetails;
      const unparsed =
        failure?.exception?.className === "SyntaxError" &&
        failure.scriptId !== undefined &&
        failure.stackTrace === undefined;
      return unparsed && !abandoned && input.expression.includes("await")
        ? runEvaluation({ ...params, replMode: true })
        : classic;
    });
  // Leave the script alive to receive the answer, but never retry an abandoned evaluation.
  const result = await orDialog(
    page,
    () => Promise.race([evaluation(), expired]).finally(() => clearTimeout(timer)),
    () => {
      abandoned = true;
      // A tracked script still needs its deadline in case its promise never settles.
      if (!control) clearTimeout(timer);
      throw dialogPending();
    },
    control,
  );
  if (result.exceptionDetails) {
    const { exception, text } = result.exceptionDetails;
    // A thrown string, boolean or null has a value but no description.
    const thrown = exception && "value" in exception ? `${text} ${exception.value}` : text;
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: exception?.description ?? thrown,
    });
  }
  const value =
    "value" in result.result ? result.result.value : (result.result.description ?? null);
  const actualBytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  if (actualBytes > MAX_EVALUATION_BYTES) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationResultTooLargeError",
      message: `Evaluation result is ${actualBytes} bytes; the limit is ${MAX_EVALUATION_BYTES}.`,
      detail: { maximumBytes: MAX_EVALUATION_BYTES },
    });
  }
  return value;
};

const frameHasText = (frame: Frame, text: string) =>
  frame
    .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
    .then((found) => found === true);

// A document can't tell that the <iframe> around it is hidden, and innerText then still returns its text.
const isFrameVisible = async (page: Page, frame: Frame) => {
  for (let current: Frame | null = frame; current && current !== page.mainFrame();) {
    await using element = await current.frameElement();
    if (!(await element.isVisible())) return false;
    current = current.parentFrame();
  }
  return true;
};

// A navigation can destroy a context mid-check; that counts as not yet.
const showsText = async (page: Page, text: string) => {
  if (await frameHasText(page.mainFrame(), text).catch(() => false)) return true;
  const found = await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map((frame) =>
        // A frame that never answers must not keep the other conditions from being checked again.
        answered(
          frameHasText(frame, text).then((has) => has && isFrameVisible(page, frame)),
          FRAME_TEXT_PROBE_MS,
        ),
      ),
  );
  return found.includes(true);
};

export const waitFor = async (page: Page, input: PreviewAutomationWaitForInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  const { text, urlIncludes } = input;
  const checks: Array<() => Promise<boolean>> = [];
  if (locator !== null) checks.push(async () => (await locator.count()) > 0);
  if (text !== undefined) {
    checks.push(() => showsText(page, text));
  }
  if (urlIncludes !== undefined) checks.push(async () => page.url().includes(urlIncludes));
  // `count()` and `evaluate()` take no timeout; a stalled check would hold the tab's control queue.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `Waited ${timeoutMs}ms without every condition holding.`,
            detail: { timeoutMs },
          }),
        ),
      timeoutMs,
    );
  });
  try {
    for (;;) {
      const results = await Promise.race([Promise.all(checks.map((check) => check())), expired]);
      if (results.every(Boolean)) return;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS)), expired]);
    }
  } finally {
    clearTimeout(timer);
  }
};

const NET_ERROR_CODES: Readonly<Record<string, number>> = {
  ERR_FAILED: -2,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CERT_AUTHORITY_INVALID: -202,
  ERR_EMPTY_RESPONSE: -324,
};

export const parseNetError = (errorText: string) => {
  // Names can hold digits, as in ERR_HTTP2_PROTOCOL_ERROR.
  const description = /ERR_[A-Z\d_]+/.exec(errorText)?.[0] ?? errorText;
  return { description, code: NET_ERROR_CODES[description] ?? -2 };
};
