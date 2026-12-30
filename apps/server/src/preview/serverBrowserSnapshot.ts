// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Playwright callbacks run outside the Effect runtime.

import {
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotInput,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationSnapshotStage,
} from "@hobotnica/contracts";
import { constVoid } from "effect/Function";
import * as Schema from "effect/Schema";
import type { CDPSession, ConsoleMessage, Frame, Locator, Page } from "playwright-core";
import * as NodeCrypto from "node:crypto";

const MAX_VISIBLE_TEXT_LENGTH = 20_000;
const MAX_SCREENSHOT_WIDTH = 1280;
const MAX_FULL_PAGE_EDGE = 8192;
const MAX_FULL_PAGE_PIXELS = 16 * 1024 * 1024;

export class ServerBrowserOperationError extends Schema.TaggedError<ServerBrowserOperationError>()(
  "ServerBrowserOperationError",
  {
    tag: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const pageRefs = new WeakMap<Page, { generation: string; refs: Map<string, string> }>();
const makeRefAllocator = () => {
  const epoch = NodeCrypto.randomBytes(2).toString("hex");
  // The randomized starting point also covers collisions in the short display epoch.
  let sequence = NodeCrypto.randomBytes(4).readUInt32BE();
  return () => `r${epoch}-${(++sequence).toString(36)}`;
};
const nextRefGeneration = makeRefAllocator();

/** Revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.refs.clear();
  }
};

export const refsFor = (page: Page) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = { generation: nextRefGeneration(), refs: new Map<string, string>() };
    pageRefs.set(page, state);
    page.on("framenavigated", () => invalidateRefs(page));
    page.on("framedetached", () => invalidateRefs(page));
  }
  return state;
};

const ARIA_REF_SELECTOR = /^\s*aria-ref\s*=\s*(\S+)\s*$/;
export const targetLocator = (
  page: Page,
  input: { readonly locator?: string | undefined; readonly selector?: string | undefined },
): Locator | null => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const ref = ARIA_REF_SELECTOR.exec(selector)?.[1];
    const nativeRef = ref === undefined ? undefined : pageRefs.get(page)?.refs.get(ref);
    if (nativeRef === undefined) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationInvalidSelectorError",
        message:
          "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
        detail: { staleRef: true },
      });
    }
    return page.locator(`aria-ref=${nativeRef}`);
  }
  // Playwright's strict locators reject ambiguous controls rather than acting on row one.
  return page.locator(selector);
};

const SNAPSHOT_STATE_SCRIPT = `(() => ({
  url: location.href,
  title: document.title,
  loading: document.readyState !== "complete",
  visibleText: "",
}))()`;

const SNAPSHOT_SCRIPT_WITH_TEXT = `(() => ({
  url: location.href,
  title: document.title,
  loading: document.readyState !== "complete",
  visibleText: document.body?.innerText || "",
}))()`;

const MASKED_VALUE = "••••••••";

/**
 * A `data:` URL carries its content, which can be a whole file, and URLs and diagnostics
 * reach tool results and provider logs. Keeps only the media type: the payload can hold any
 * character and parameters are page-chosen too.
 */
export const withoutDataPayload = (url: string) => {
  // Read the scheme as a browser would: it ignores leading controls and spaces, and tabs and
  // newlines anywhere. A snapshot's YAML value may be quoted and escaped; an escape that isn't a
  // tab or newline still decodes to something that can't start a scheme.
  const value = url
    .replace(/^["']/, "")
    .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|.)/gi, (_escape, code: string) =>
      code.length > 1
        ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
        : ({ t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\" }[code] ?? "\u0001"),
    )
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+/, "");
  const parsed = /^data:([^,;]*)/i.exec(value);
  if (!parsed) return url;
  const type = parsed[1]!.trim();
  const mediaType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : "";
  return `data:${mediaType},…`;
};

// A data payload can contain any character, so discard the rest of the diagnostic.
export const withoutDiagnosticDataPayload = (text: string) =>
  text.replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

// Messages without arguments are Chromium's own diagnostics, such as a CSP violation.
export const consoleText = (message: ConsoleMessage) =>
  message.args().length > 0 ? message.text() : withoutDiagnosticDataPayload(message.text());

// Split on LF alone: a value keeps any U+2028 that a multiline regex would treat as a line end.
const withoutTreeDataPayloads = (tree: string) =>
  tree
    .split("\n")
    .map((line) => {
      const url = /^(\s*- \/url: )(.*)$/s.exec(line);
      return url ? url[1] + withoutDataPayload(url[2]!) : line;
    })
    .join("\n");

// The broker waits 15s for the host; a snapshot, retry included, answers well before.
const SNAPSHOT_TIMEOUT_MS = 10_000;
const FRAME_ANSWER_MS = 1_000;
const CATCH_UP_FRAMES = 30;
const CATCH_UP_LIMIT_MS = 2_000;

// Include password and CSS-masked text in open shadow roots, normalized like accessible text.
const DOTTED_SCRIPT = `(() => {
  const values = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot);
      const field = element.localName === "input" || element.localName === "textarea";
      if (!field && !element.isContentEditable) continue;
      const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
      if (element.type !== "password" && (dots === "none" || dots === "")) continue;
      // Raw as page text shows it, and normalized as the tree does.
      for (const value of field ? [element.value, element.defaultValue] : [element.textContent ?? ""])
        values.push(value, value.replace(/[\\u200b\\u00ad]/g, "").trim().replace(/\\s+/g, " "));
    }
  };
  visit(document);
  return [...new Set(values.filter((value) => value.trim()))];
})()`;

const pageChanged = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: "The page changed while capturing its snapshot. Take another snapshot.",
  });

type SnapshotStage = typeof PreviewAutomationSnapshotStage.Type;

/**
 * Running stages are counted, since a retry can overlap the previous attempt's unanswered
 * screenshot. A stage whose own timeout fired has stopped running but is still the cause.
 */
interface SnapshotStages {
  revokedTargetRef?: boolean;
  readonly running: Map<SnapshotStage, number>;
  readonly timedOut: Set<SnapshotStage>;
}

const snapshotTimedOut = (stages?: SnapshotStages, timeoutMs = SNAPSHOT_TIMEOUT_MS) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `Snapshot capture timed out after ${timeoutMs}ms. Try the snapshot again.`,
    detail: {
      timeoutMs,
      pendingStages: stages ? [...new Set([...stages.timedOut, ...stages.running.keys()])] : [],
    },
  });

const frameUnanswered = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `A frame on the page didn't answer within ${FRAME_ANSWER_MS}ms, so its content couldn't be checked for hidden values. Try the snapshot again.`,
    detail: { timeoutMs: FRAME_ANSWER_MS, pendingStages: ["frames"] },
  });

const isTimeout = (cause: unknown) => cause instanceof Error && cause.name === "TimeoutError";

const VALUE_TOO_LONG = "A password field holds a value too long to hide, so no snapshot was taken.";

/** Reuse one CDP session per out-of-process frame across snapshots. */
const frameSessions = new WeakMap<Frame, Promise<CDPSession>>();

/** Returns undefined on failure or frame timeout. */
export const answered = <A>(promise: Promise<A>, timeoutMs = FRAME_ANSWER_MS) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  return Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
};

const settle = (cdp: CDPSession, frames = 2) =>
  cdp.send("Runtime.evaluate", {
    expression: `(async () => {
      const paint = async (frames) => {
        while (frames-- > 0) await new Promise(requestAnimationFrame);
      };
      await paint(${frames});
      const ended = Promise.allSettled(document.getAnimations()
        .filter(animation => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity)
        .map(animation => animation.finished));
      await Promise.race([ended, new Promise(resolve => setTimeout(resolve, ${CATCH_UP_LIMIT_MS}))]);
      await paint(2);
    })()`,
    awaitPromise: true,
  });

/** Give visibility handlers, observers and finite animations time to update the resumed page. */
export const catchUp = (page: Page, cdp: CDPSession) =>
  answered(
    settle(cdp, CATCH_UP_FRAMES).catch(async () => {
      // A reload can destroy the execution context before Playwright sees the navigation.
      await settle(cdp);
      await page.waitForLoadState();
      await settle(cdp);
    }),
    CATCH_UP_LIMIT_MS,
  );

/** Isolated worlds prevent spoofing. Missing own-frame reads or changed frames fail; other missing reads return undefined. */
const openReaders = async (page: Page, cdp: CDPSession) => {
  const frames = page.frames();
  const owners = new Map<Frame, CDPSession | undefined>(
    await Promise.all(
      frames.map(async (frame) => {
        if (frame === page.mainFrame()) return [frame, cdp] as const;
        const session = frameSessions.get(frame) ?? page.context().newCDPSession(frame);
        frameSessions.set(frame, session);
        try {
          return [frame, await session] as const;
        } catch {
          frameSessions.delete(frame);
          // Falls back to the parent session, failing if the frame is absent from it.
          return [frame, undefined] as const;
        }
      }),
    ),
  );
  const ownerOf = (frame: Frame): CDPSession => {
    const owner = owners.get(frame);
    if (owner !== undefined) return owner;
    const parent = frame.parentFrame();
    return parent ? ownerOf(parent) : cdp;
  };
  const sessionReader = (frame: Frame, session: CDPSession) => {
    const owned = frames.filter((each) => ownerOf(each) === session);
    const open = async () => {
      const { frameTree } = await session.send("Page.getFrameTree");
      const ids = (node: typeof frameTree): Array<string> => [
        node.frame.id,
        ...(node.childFrames ?? []).flatMap(ids),
      ];
      // A frame Playwright knows but this session doesn't would go unread.
      if (ids(frameTree).length !== owned.length) throw pageChanged();
      return Promise.all(
        ids(frameTree).map(async (frameId) => {
          const world = await session.send("Page.createIsolatedWorld", {
            frameId,
            worldName: "hobotnica-preview",
          });
          return world.executionContextId;
        }),
      );
    };
    let contexts: ReturnType<typeof open> | undefined;
    const read = async () => {
      const values = (contexts ??= open()).then((ids) =>
        Promise.all(
          ids.map(async (contextId) => {
            const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
              contextId,
              expression: DOTTED_SCRIPT,
              returnByValue: true,
            });
            if (exceptionDetails) throw pageChanged();
            return result.value as Array<string>;
          }),
        ),
      );
      try {
        return (await values).flat();
      } catch (cause) {
        // The frame may have moved to another process; the next snapshot opens a new session.
        if (session !== cdp) {
          frameSessions.delete(frame);
          void session.detach().catch(constVoid);
        }
        throw cause;
      }
    };
    return { frames: owned, read };
  };
  const readers = [
    sessionReader(page.mainFrame(), cdp),
    ...frames.flatMap((frame) => {
      const owner = owners.get(frame);
      return owner === undefined || owner === cdp ? [] : [sessionReader(frame, owner)];
    }),
  ];
  return {
    readers,
    read: async (before?: ReadonlyArray<unknown>) => {
      const now = page.frames();
      if (now.length !== frames.length || now.some((frame, i) => frame !== frames[i])) {
        throw pageChanged();
      }
      return Promise.all(
        readers.map((reader, i) => {
          if (i === 0) return reader.read().catch(() => Promise.reject(pageChanged()));
          return before && !before[i] ? undefined : answered(reader.read());
        }),
      );
    },
  };
};

/** Short values need word boundaries to avoid masking unrelated text. */
const dottedPattern = (values: ReadonlyArray<string>) => {
  const sources = values
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      // Playwright writes control characters like JSON does, with \xNN for the unnamed ones.
      const quoted = value.replace(/[\\"\p{Cc}]/gu, (char) =>
        '\\"\b\f\n\r\t'.includes(char)
          ? JSON.stringify(char).slice(1, -1)
          : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
      );
      const forms = [value, json, quoted].flatMap((form) => [form, form.replaceAll("'", "''")]);
      return [...new Set(forms)].map((form) => ({ form, word: value.length < 4 }));
    })
    // Longest first, so a form inside another never leaves the rest showing.
    .toSorted((a, b) => b.form.length - a.form.length)
    .map(({ form, word }) => {
      const literal = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return word ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal;
    });
  if (sources.length === 0) return undefined;
  const pattern = new RegExp(sources.join("|"), "gu");
  try {
    // Force regex compilation for one-byte and two-byte strings now; size errors name every value.
    pattern.test("");
    pattern.test("\u2022");
  } catch {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: VALUE_TOO_LONG,
    });
  }
  return pattern;
};

// Playwright single-quotes keys containing ': ' and leaves /.../ names unquoted. Recognize only its attributes so name text cannot spoof them.
const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|aria-hidden|checked(?:=mixed)?|disabled|expanded|invalid(?:=grammar|=spelling)?|level=\d+|pressed(?:=mixed)?|selected|ref=(?:f\d+)?e\d+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/;

/** Preserve roles and attributes so refs work; unquoted /.../ names can make matches cross boundaries. */
const maskTree = (tree: string, dotted: RegExp) =>
  tree
    .split("\n")
    .map((line) => {
      const node = TREE_LINE.exec(line);
      const name = node?.[1]?.length ?? 0;
      const attributes = name + (node?.[2]?.length ?? 0);
      const end = attributes + (node?.[3]?.length ?? 0);
      const kept = (from: number, to: number) => to <= name || (from >= attributes && to <= end);
      return line.replace(dotted, (match: string, offset: number) =>
        kept(offset, offset + match.length) ? match : MASKED_VALUE,
      );
    })
    .join("\n");

type FrameElement = {
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  readonly clientLeft: number;
  readonly clientTop: number;
  getBoundingClientRect(): {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
};

// Serialized into the page's main world, so it must not reference module scope.
const frameContentOffset = (element: unknown) => {
  const iframe = element as FrameElement;
  const style = (
    globalThis as unknown as {
      getComputedStyle: (element: unknown) => {
        readonly paddingLeft: string;
        readonly paddingTop: string;
      };
    }
  ).getComputedStyle(iframe);
  const rect = iframe.getBoundingClientRect();
  const scaleX = rect.width / iframe.offsetWidth || 1;
  const scaleY = rect.height / iframe.offsetHeight || 1;
  return {
    x: Math.round(rect.x) + (iframe.clientLeft + Number.parseFloat(style.paddingLeft)) * scaleX,
    y: Math.round(rect.y) + (iframe.clientTop + Number.parseFloat(style.paddingTop)) * scaleY,
    scaleX,
    scaleY,
  };
};

type FrameTransform = ReturnType<typeof frameContentOffset>;
const identityTransform = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
const composeFrames = (parent: FrameTransform, child: FrameTransform) => ({
  x: parent.x + child.x * parent.scaleX,
  y: parent.y + child.y * parent.scaleY,
  scaleX: parent.scaleX * child.scaleX,
  scaleY: parent.scaleY * child.scaleY,
});

// A scoped tree omits the frames that contain its root. Match Playwright's rounded iframe boxes.
const scopeTransform = async (page: Page, target: Locator) => {
  await using element = await target.elementHandle({ timeout: 2_000 });
  const ancestors: FrameTransform[] = [];
  for (let frame = await element.ownerFrame(); frame !== page.mainFrame();) {
    if (!frame) throw pageChanged();
    await using iframe = await frame.frameElement();
    ancestors.push(await iframe.evaluate(frameContentOffset));
    frame = frame.parentFrame();
  }
  return ancestors.reduceRight(composeFrames, identityTransform);
};

const TREE_BOX = / \[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/;

/** Playwright measures boxes from their own frame's corner; clicks by coordinates use the page's viewport. */
const withViewportBoxes = async (page: Page, tree: string, target: Locator | null) => {
  if (page.frames().length === 1) return tree;
  const root = target ? await scopeTransform(page, target) : identityTransform;
  const lines = await Promise.all(
    tree.split("\n").map(async (line) => {
      const node = TREE_LINE.exec(line);
      const attributes = node?.[3] ?? "";
      const box = TREE_BOX.exec(attributes)?.slice(1).map(Number);
      if (!node || !box) return { line };
      const ref =
        /^\s*- iframe$/.test(node[1]!) && node[4] === ":" && /\[ref=(\w+)\]/.exec(attributes);
      const content = ref
        ? await page.locator(`aria-ref=${ref[1]}`).evaluate(frameContentOffset, undefined, {
            timeout: 2_000,
          })
        : undefined;
      const start = node[1]!.length + (node[2]?.length ?? 0);
      return { line, box, attributes, start, content };
    }),
  );
  const enclosing: Array<FrameTransform & { indent: number }> = [];
  return lines
    .map(({ line, box, attributes, start, content }) => {
      const indent = line.search(/\S/);
      while (enclosing.length > 0 && indent <= enclosing.at(-1)!.indent) enclosing.pop();
      if (!box) return line;
      const frame = enclosing.at(-1) ?? root;
      const [left, top, width, height] = box as [number, number, number, number];
      const x = frame.x + left * frame.scaleX;
      const y = frame.y + top * frame.scaleY;
      if (content) enclosing.push({ indent, ...composeFrames(frame, content) });
      const shifted = [x, y, width * frame.scaleX, height * frame.scaleY].map(Math.round);
      return (
        line.slice(0, start) +
        attributes.replace(TREE_BOX, ` [box=${shifted.join(",")}]`) +
        line.slice(start + attributes.length)
      );
    })
    .join("\n");
};

/** Chromium sizes the capture, so the reported size is read from the PNG header. */
const pngSize = (base64: string) => {
  const header = Buffer.from(base64.slice(0, 32), "base64");
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

const scaledSize = (size: { readonly width: number; readonly height: number }, scale: number) =>
  scale < 1
    ? { width: Math.round(size.width * scale), height: Math.round(size.height * scale) }
    : size;

/**
 * A page's display ratio and CSS viewport, read in an isolated world since page script can
 * reassign `devicePixelRatio`, `innerWidth`, and `innerHeight` in its own, and its page zoom.
 */
const readPageMetrics = async (cdp: CDPSession) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "hobotnica-preview-metrics",
  });
  let { cssVisualViewport } = await cdp.send("Page.getLayoutMetrics");
  // Desktop zoom applies asynchronously; bracket the CSS metrics to reject a torn read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const zoom = cssVisualViewport.zoom ?? 1;
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: "({ ratio: devicePixelRatio, width: innerWidth, height: innerHeight })",
      contextId: executionContextId,
      returnByValue: true,
    });
    ({ cssVisualViewport } = await cdp.send("Page.getLayoutMetrics"));
    if ((cssVisualViewport.zoom ?? 1) === zoom) {
      const { ratio, width, height } = result.value as {
        readonly ratio: number;
        readonly width: number;
        readonly height: number;
      };
      return { ratio, width, height, zoom };
    }
  }
  throw new Error(
    "The page's zoom kept changing while the snapshot read its size. Try the snapshot again.",
  );
};

export interface SnapshotCaptureOps {
  readonly captureViewport: (
    cdp: CDPSession,
    options: {
      readonly format: "png" | "jpeg";
      readonly quality?: number;
      readonly clip?: { readonly width: number; readonly height: number };
    },
  ) => Promise<string>;
  readonly jpegSize: (base64: string) => { readonly width: number; readonly height: number };
}

/** Runs in the page's own isolated world, as the server has no image library. */
const SHRINK_PNG = `async function (png, width, height) {
  const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  // Namespaced, as an XML document's createElement makes a plain element with no getContext.
  const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
}`;

const shrinkPng = async (cdp: CDPSession, png: string, scale: number) => {
  const size = pngSize(png);
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "hobotnica-preview-screenshot",
  });
  const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
    functionDeclaration: SHRINK_PNG,
    executionContextId,
    arguments: [
      { value: png },
      { value: Math.round(size.width * scale) },
      { value: Math.round(size.height * scale) },
    ],
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error("The snapshot could not shrink its screenshot.");
  return result.value as string;
};

export type SnapshotInput = PreviewAutomationSnapshotInput & {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly renderScale: number;
  readonly exactViewportSize?: boolean;
  readonly fullScreenshot?: boolean | undefined;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: PreviewAutomationSnapshot["actionTimeline"];
  /** The caller's absolute deadline (`Date.now()` epoch ms); the capture never runs past it. */
  readonly deadline?: number | undefined;
};

/** The scale a page renders at and its viewport in device-independent pixels. */
const renderingOf = (input: SnapshotInput) => ({
  renderScale: input.renderScale,
  viewport: input.page.viewportSize() ?? { width: 1280, height: 800 },
});

const fullPageCapture = async (cdp: CDPSession) => {
  const { ratio } = await readPageMetrics(cdp);
  const { cssContentSize } = await cdp.send("Page.getLayoutMetrics");
  const width = Math.max(
    1,
    Math.min(Math.ceil(cssContentSize.width), Math.floor(MAX_FULL_PAGE_EDGE / ratio)),
  );
  const pixelWidth = Math.round(width * ratio);
  const maxHeight = Math.min(MAX_FULL_PAGE_EDGE, Math.floor(MAX_FULL_PAGE_PIXELS / pixelWidth));
  const height = Math.max(
    1,
    Math.min(Math.ceil(cssContentSize.height), Math.floor(maxHeight / ratio)),
  );
  const size = { width: pixelWidth, height: Math.round(height * ratio) };
  return {
    clip: { width, height },
    size: scaledSize(size, Math.min(1, MAX_SCREENSHOT_WIDTH / size.width)),
  };
};

const capture = async (
  input: SnapshotInput,
  deadline: number,
  budgetMs: number,
  stages: SnapshotStages,
  metadataOnly: boolean,
  ops: SnapshotCaptureOps,
) => {
  const { running } = stages;
  const track = async <A>(stage: SnapshotStage, operation: () => Promise<A>) => {
    running.set(stage, (running.get(stage) ?? 0) + 1);
    try {
      const result = await operation();
      stages.timedOut.delete(stage);
      return result;
    } catch (cause) {
      if (isTimeout(cause)) stages.timedOut.add(stage);
      throw cause;
    } finally {
      const count = (running.get(stage) ?? 1) - 1;
      if (count === 0) running.delete(stage);
      else running.set(stage, count);
    }
  };
  const fullPage = input.fullPage
    ? await track("metrics", () => fullPageCapture(input.cdp))
    : undefined;
  const rendering = fullPage === undefined ? renderingOf(input) : undefined;
  const viewportPixels = rendering && {
    width: rendering.viewport.width * rendering.renderScale,
    height: rendering.viewport.height * rendering.renderScale,
  };
  const scale = viewportPixels ? Math.min(1, MAX_SCREENSHOT_WIDTH / viewportPixels.width) : 1;
  // A late metrics reply must not begin a capture the caller no longer waits for.
  if (Date.now() >= deadline) throw snapshotTimedOut(undefined, budgetMs);
  const target = targetLocator(input.page, input);
  const state = refsFor(input.page);
  invalidateRefs(input.page);
  stages.revokedTargetRef = ARIA_REF_SELECTOR.test(input.locator ?? input.selector ?? "");
  const generation = state.generation;
  const { readers, read } = await track("frames", () => openReaders(input.page, input.cdp));
  const before = await track("frames", () => read());
  const includes = (section: NonNullable<SnapshotInput["sections"]>[number]) =>
    input.sections === undefined || input.sections.includes(section);
  const scopedText =
    target && includes("visibleText")
      ? await track("page state", () =>
          target.innerText({ timeout: Math.max(1, deadline - Date.now()) }),
        )
      : undefined;
  // Bracket the tree with value reads to detect changes; await tree completion before retrying failed captures.
  const estimatedSize = metadataOnly
    ? (fullPage?.size ??
      (input.exactViewportSize && viewportPixels
        ? scaledSize(
            {
              width: Math.round(viewportPixels.width),
              height: Math.round(viewportPixels.height),
            },
            scale,
          )
        : undefined))
    : undefined;
  const pageStateScript =
    includes("visibleText") && target === null ? SNAPSHOT_SCRIPT_WITH_TEXT : SNAPSHOT_STATE_SCRIPT;
  const pageAndScreenshot = Promise.all([
    track(
      "page state",
      () =>
        input.page.evaluate(pageStateScript) as Promise<
          Pick<PreviewAutomationSnapshot, "url" | "title" | "loading" | "visibleText">
        >,
    ),
    // Desktop and emulated zooms can drift from the reported CSS viewport.
    estimatedSize !== undefined
      ? undefined
      : track("screenshot", () =>
          metadataOnly
            ? ops.captureViewport(input.cdp, { format: "jpeg", quality: 10 }).then((data) => ({
                data,
                full: undefined,
              }))
            : ops
                .captureViewport(input.cdp, {
                  format: "png",
                  ...(fullPage && { clip: fullPage.clip }),
                })
                .then(async (full) => {
                  const captureScale = fullPage
                    ? Math.min(1, MAX_SCREENSHOT_WIDTH / pngSize(full).width)
                    : scale;
                  return captureScale < 1
                    ? {
                        data: await shrinkPng(input.cdp, full, captureScale),
                        full: input.fullScreenshot ? full : undefined,
                      }
                    : { data: full, full: undefined };
                }),
        ),
  ]);
  void pageAndScreenshot.catch(constVoid);
  // Leaves time for the second read; scale the reserve to short follow-up deadlines so the
  // accessibility tree still receives a meaningful share of the capture budget.
  const remainingForTree = Math.max(1, deadline - Date.now());
  const secondReadReserve = Math.min(2_000, Math.floor(remainingForTree / 3));
  const tree = !includes("accessibilityTree")
    ? ""
    : await track("accessibility tree", () =>
        (target ?? input.page).ariaSnapshot({
          mode: "ai",
          boxes: input.includeBoxes === true,
          timeout: Math.max(1, remainingForTree - secondReadReserve),
        }),
      );
  const [after, viewportTree] = await Promise.all([
    track("frames", () => read(before)),
    input.includeBoxes && tree
      ? track("frames", () => withViewportBoxes(input.page, tree, target))
      : tree,
  ]);
  // A value that changed meanwhile may be in the tree under neither reading.
  if (after.some((values, i) => values && JSON.stringify(values) !== JSON.stringify(before[i])))
    throw pageChanged();
  const dotted = dottedPattern(after.flatMap((values) => values ?? []));
  // Unread frames can expose values only if their content appears in the tree.
  const unread = readers.flatMap((reader, i) => (after[i] ? [] : reader.frames));
  const filled = /^\s*- iframe (?:\[active\] )?\[ref=(\S+?)\].*:$/gm;
  for (const [, ref] of unread.length ? tree.matchAll(filled) : []) {
    const iframe = await track("frames", () =>
      input.page.locator(`aria-ref=${ref}`).elementHandle({ timeout: 2_000 }),
    );
    if (!iframe) throw pageChanged();
    let frame: Frame | null;
    try {
      frame = await track("frames", () => iframe.contentFrame());
    } finally {
      void iframe.dispose().catch(constVoid);
    }
    if (frame && unread.includes(frame)) throw frameUnanswered();
  }
  const [page, frame] = await pageAndScreenshot;
  const full = frame?.full;
  if (state.generation !== generation) throw pageChanged();
  const mask = (text: string) => (dotted ? text.replace(dotted, MASKED_VALUE) : text);
  // Redacted before the cut, so a payload crossing it can't leave its start showing, and before
  // masking, which could hide the `data:` scheme behind a password value's dots.
  const redacted = withoutTreeDataPayloads(viewportTree);
  const accessibilityTree = (dotted ? maskTree(redacted, dotted) : redacted)
    .slice(0, MAX_VISIBLE_TEXT_LENGTH)
    .replace(/\[ref=((?:f\d+)?e\d+)\]/g, (_match, nativeRef: string) => {
      const ref = `${generation}-${nativeRef}`;
      state.refs.set(ref, nativeRef);
      return `[ref=${ref}]`;
    });
  return {
    ...page,
    url: withoutDataPayload(page.url),
    // Mask text before truncating so a value crossing the cut cannot leak its prefix.
    visibleText: includes("visibleText")
      ? mask(scopedText ?? page.visibleText).slice(0, MAX_VISIBLE_TEXT_LENGTH)
      : "",
    accessibilityTree,
    consoleEntries: includes("consoleEntries") ? [...input.consoleEntries] : [],
    networkEntries: includes("networkEntries") ? [...input.networkEntries] : [],
    actionTimeline: includes("actionTimeline") ? [...input.actionTimeline] : [],
    // Reports the size the PNG path would have shrunk to.
    screenshot: metadataOnly
      ? (estimatedSize ?? scaledSize(ops.jpegSize(frame!.data), scale))
      : { mimeType: "image/png" as const, data: frame!.data, ...pngSize(frame!.data) },
    ...(full !== undefined ? { fullScreenshot: { data: full, ...pngSize(full) } } : {}),
  };
};

/** Snapshots begun per page; observers' snapshots aren't queued, so two can overlap. */
const snapshotTurns = new WeakMap<Page, number>();

export const runSnapshot = async (
  input: SnapshotInput,
  metadataOnly: boolean,
  ops: SnapshotCaptureOps,
): Promise<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata> => {
  const started = Date.now();
  const deadline = Math.min(started + SNAPSHOT_TIMEOUT_MS, input.deadline ?? Infinity);
  const budgetMs = Math.max(0, Math.floor(deadline - started));
  // An expired capture starts nothing, so it leaves the page's refs and turn untouched.
  if (budgetMs <= 0)
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message:
        "The request's deadline passed before its snapshot could start. Take another snapshot.",
    });
  const stages: SnapshotStages = { running: new Map(), timedOut: new Set() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(snapshotTimedOut(stages, budgetMs)), budgetMs);
  });
  const turn = (snapshotTurns.get(input.page) ?? 0) + 1;
  snapshotTurns.set(input.page, turn);
  // Retry only before the deadline and the next snapshot, whose refs a later retry would revoke.
  const captured = capture(input, deadline, budgetMs, stages, metadataOnly, ops).catch(
    (cause: unknown) =>
      Date.now() < deadline &&
      snapshotTurns.get(input.page) === turn &&
      !stages.revokedTargetRef &&
      !(cause instanceof Error && cause.message === VALUE_TOO_LONG)
        ? capture(input, deadline, budgetMs, stages, metadataOnly, ops)
        : Promise.reject(cause),
  );
  try {
    return await Promise.race([captured, expired]);
  } catch (cause) {
    throw isTimeout(cause) ? snapshotTimedOut(stages, budgetMs) : cause;
  } finally {
    clearTimeout(timer);
  }
};
