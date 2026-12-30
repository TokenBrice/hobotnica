import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** Claude Code spills oversized results to files, losing locators; bound both text and its preferred structuredContent. */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_VISIBLE_TEXT_CHARS = 8_000;
// Page text and the ARIA tree both shrink to this before either drops below it.
const SNAPSHOT_TEXT_FLOOR_CHARS = 2_000;
const MAX_SNAPSHOT_LOG_ENTRIES = 40;
const MAX_SNAPSHOT_LOG_TEXT_CHARS = 500;
export const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;

export const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");
export const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const cutEntryStrings = <A>(entry: A): A =>
  typeof entry === "object" && entry !== null
    ? (Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key,
          typeof value === "string" ? cutText(value, MAX_SNAPSHOT_LOG_TEXT_CHARS) : value,
        ]),
      ) as A)
    : entry;

const hasLongString = (entry: unknown, max: number) =>
  typeof entry === "object" &&
  entry !== null &&
  Object.values(entry).some((value) => typeof value === "string" && value.length > max);

export type SnapshotMetadata = {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly consoleEntries: ReadonlyArray<unknown>;
  readonly networkEntries: ReadonlyArray<unknown>;
  readonly actionTimeline: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
};

const halveToFloor = (chars: number) =>
  chars > SNAPSHOT_TEXT_FLOOR_CHARS
    ? Math.max(SNAPSHOT_TEXT_FLOOR_CHARS, Math.floor(chars / 2))
    : Math.floor(chars / 2);

export const boundSnapshotMetadata = (metadata: SnapshotMetadata) => {
  const omitted: Array<string> = [];
  const { accessibilityTree, ...withoutTree } = metadata;
  const ariaTree = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  if (accessibilityTree !== undefined && ariaTree === undefined) {
    omitted.push("accessibilityTree (use preview_evaluate)");
  }
  const diagnostic = (entry: unknown) =>
    typeof entry === "object" &&
    entry !== null &&
    (("level" in entry && ["warn", "warning", "error"].includes(String(entry.level))) ||
      ("failed" in entry && entry.failed === true) ||
      ("status" in entry && typeof entry.status === "number" && entry.status >= 400));
  const tail = <A>(entries: ReadonlyArray<A>, label: string) => {
    if (entries.length > MAX_SNAPSHOT_LOG_ENTRIES) {
      omitted.push(`${entries.length - MAX_SNAPSHOT_LOG_ENTRIES} older ${label}`);
    }
    const priority = entries.filter(diagnostic).slice(-MAX_SNAPSHOT_LOG_ENTRIES);
    const room = MAX_SNAPSHOT_LOG_ENTRIES - priority.length;
    const ordinary = room === 0 ? [] : entries.filter((entry) => !diagnostic(entry)).slice(-room);
    const selected = new Set([...priority, ...ordinary]);
    const kept = entries.filter((entry) => selected.has(entry));
    if (kept.some((entry) => hasLongString(entry, MAX_SNAPSHOT_LOG_TEXT_CHARS))) {
      omitted.push(`${label} text after ${MAX_SNAPSHOT_LOG_TEXT_CHARS} characters`);
    }
    return kept.map(cutEntryStrings);
  };
  if (
    metadata.url.length > MAX_SNAPSHOT_IDENTIFIER_CHARS ||
    metadata.title.length > MAX_SNAPSHOT_IDENTIFIER_CHARS
  ) {
    omitted.push(`url or title after ${MAX_SNAPSHOT_IDENTIFIER_CHARS} characters`);
  }
  const bounded = {
    ...withoutTree,
    url: cutText(metadata.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    title: cutText(metadata.title, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    consoleEntries: tail(metadata.consoleEntries, "console entries"),
    networkEntries: tail(metadata.networkEntries, "network entries"),
    actionTimeline: tail(metadata.actionTimeline, "action timeline entries"),
  };

  // Per-field character caps can still exceed the total byte ceiling.
  const shedOrder = ["actionTimeline", "networkEntries", "consoleEntries"] as const;
  const lists: Record<(typeof shedOrder)[number], ReadonlyArray<unknown>> = {
    consoleEntries: bounded.consoleEntries,
    networkEntries: bounded.networkEntries,
    actionTimeline: bounded.actionTimeline,
  };
  const dropped: Record<(typeof shedOrder)[number], number> = {
    consoleEntries: 0,
    networkEntries: 0,
    actionTimeline: 0,
  };
  const maxVisibleTextChars = Math.min(
    metadata.visibleText.length,
    MAX_SNAPSHOT_VISIBLE_TEXT_CHARS,
  );
  const maxAriaTreeChars = Math.min(ariaTree?.length ?? 0, 20_000);
  let visibleTextChars = maxVisibleTextChars;
  let ariaTreeChars = maxAriaTreeChars;
  let lastOverAriaTreeChars = maxAriaTreeChars;
  let shrankAriaTree = false;
  const value = () => ({
    ...bounded,
    ...(ariaTree === undefined ? {} : { accessibilityTree: cutText(ariaTree, ariaTreeChars) }),
    visibleText: cutText(metadata.visibleText, visibleTextChars),
    ...lists,
  });
  let text = encodeJsonText(value());
  while (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES) {
    const ordinary = shedOrder.find((candidate) =>
      lists[candidate].some((entry) => !diagnostic(entry)),
    );
    const key =
      ordinary ??
      (visibleTextChars > SNAPSHOT_TEXT_FLOOR_CHARS
        ? "visibleText"
        : ariaTreeChars > SNAPSHOT_TEXT_FLOOR_CHARS
          ? "accessibilityTree"
          : visibleTextChars > 0
            ? "visibleText"
            : (shedOrder.find((candidate) => lists[candidate].length > 0) ??
              (ariaTreeChars > 0 ? "accessibilityTree" : undefined)));
    if (key === undefined) break;
    if (key === "visibleText") {
      visibleTextChars = halveToFloor(visibleTextChars);
    } else if (key === "accessibilityTree") {
      lastOverAriaTreeChars = ariaTreeChars;
      shrankAriaTree = true;
      ariaTreeChars = halveToFloor(ariaTreeChars);
    } else {
      const entries = lists[key];
      const index = ordinary === undefined ? 0 : entries.findIndex((entry) => !diagnostic(entry));
      dropped[key] += 1;
      lists[key] = entries.filter((_entry, offset) => offset !== index);
    }
    text = encodeJsonText(value());
  }
  const refillToFit = (
    current: number,
    upperBound: number,
    source: string,
    preferLineBoundary: boolean,
    assign: (chars: number) => void,
  ) => {
    if (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES || current >= upperBound) return current;
    let lo = current;
    let hi = upperBound;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      assign(mid);
      if (utf8Length(encodeJsonText(value())) <= MAX_SNAPSHOT_TEXT_BYTES) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    let best = lo;
    if (preferLineBoundary && best < source.length) {
      const nl = source.lastIndexOf("\n", best);
      if (nl >= current) best = nl;
    }
    assign(best);
    text = encodeJsonText(value());
    return best;
  };
  // Refill ARIA tree to the largest fitting line/code-point boundary so locators/refs are preserved.
  if (ariaTree !== undefined && shrankAriaTree) {
    ariaTreeChars = refillToFit(ariaTreeChars, lastOverAriaTreeChars, ariaTree, true, (chars) => {
      ariaTreeChars = chars;
    });
  }
  if (visibleTextChars < metadata.visibleText.length) {
    omitted.push(
      `visibleText after ${visibleTextChars} characters (use preview_evaluate for more)`,
    );
  }
  if (ariaTree !== undefined && ariaTreeChars < ariaTree.length) {
    omitted.push(`accessibilityTree after ${ariaTreeChars} characters`);
  }
  for (const key of shedOrder) {
    if (dropped[key] > 0) {
      omitted.push(`${dropped[key]} of ${bounded[key].length} ${key}`);
    }
  }
  return { value: value(), text, omitted };
};

const MAX_SCREENSHOT_SLUG_LENGTH = 40;

const screenshotSlug = (text: string, fallback: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SCREENSHOT_SLUG_LENGTH)
    .replace(/-+$/g, "") || fallback;

export const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    return screenshotSlug(new URL(rawUrl).hostname, "site");
  } catch {
    return "site";
  }
};

export const htmlPreviewSlug = (payload: Schema.Json) => {
  const path = Predicate.isReadonlyObject(payload) ? payload.path : undefined;
  return typeof path === "string"
    ? screenshotSlug(
        path
          .split("/")
          .at(-1)!
          .replace(/\.html?$/i, ""),
        "page",
      )
    : "inline";
};
