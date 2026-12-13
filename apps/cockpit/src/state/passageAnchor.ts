export const SCROLL_ANCHOR_ATTRIBUTE = "data-scroll-anchor";

export interface ScrollAnchor {
  readonly itemKey: string;
  readonly offsetPx: number;
}

export interface PassageBlockAnchor {
  readonly index: number;
  readonly tag: string;
  readonly offsetPx: number;
  readonly progress: number;
  readonly heightPx: number;
  readonly textFingerprint?: string;
  readonly codeLineIndex?: number;
  readonly codeLineOffsetPx?: number;
  readonly codeLineProgress?: number;
  readonly codeLineHeightPx?: number;
  readonly codeLineCount?: number;
  readonly codeLineFingerprint?: string;
}

export interface PassageAnchor extends ScrollAnchor {
  readonly itemKey: string;
  readonly offsetPx: number;
  readonly itemProgress?: number;
  readonly itemHeightPx?: number;
  readonly contentWidthPx?: number;
  readonly block?: PassageBlockAnchor;
}

const PASSAGE_BLOCK_SELECTOR =
  "[data-code-block], pre, p, h1, h2, h3, h4, h5, h6, li, blockquote, tr, details, [data-local-media], figure, hr";
const INNER_BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, pre, [data-code-block], li, tr";
const LOOSE_LIST_CHILD_SELECTOR = "p, pre, [data-code-block]";
const EXPLICIT_CODE_LINE_SELECTOR = "[data-code-line], [data-line], .line, .code-line";
const FINGERPRINT_MAX_LEN = 48;
const TRAILING_BLOCK_SNAP_PX = 64;

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function escapeAttributeValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

function rectHeight(rect: DOMRect): number {
  return typeof rect.height === "number" && Number.isFinite(rect.height)
    ? rect.height
    : Math.max(0, rect.bottom - rect.top);
}

function rectWidth(rect: DOMRect): number {
  if (typeof rect.width === "number" && Number.isFinite(rect.width)) return rect.width;
  if (
    typeof rect.right === "number" &&
    typeof rect.left === "number" &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.left)
  ) {
    return Math.max(0, rect.right - rect.left);
  }
  return 0;
}

function normalizeFingerprint(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const compact = text.replace(/\s+/gu, " ").trim();
  if (compact.length === 0) return undefined;
  return compact.length > FINGERPRINT_MAX_LEN ? compact.slice(0, FINGERPRINT_MAX_LEN) : compact;
}

export function toScrollAnchor(anchor: ScrollAnchor): ScrollAnchor {
  return { itemKey: anchor.itemKey, offsetPx: anchor.offsetPx };
}

export function findAnchorElement(content: HTMLElement, itemKey: string): Element | null {
  return content.querySelector(`[${SCROLL_ANCHOR_ATTRIBUTE}="${escapeAttributeValue(itemKey)}"]`);
}

// React <Activity mode="hidden"> hides subtrees via inline display:none without unmounting refs.
export function isScrollerHidden(el: HTMLElement): boolean {
  if (!el.isConnected) return true;
  for (let node: HTMLElement | null = el; node !== null; node = node.parentElement) {
    if (node.style.display === "none") return true;
  }
  return false;
}

export function measureContentWidth(scroller: HTMLElement, content: HTMLElement): number {
  const contentRectW = rectWidth(content.getBoundingClientRect());
  if (contentRectW > 0) return Math.round(contentRectW);
  if (content.clientWidth > 0) return Math.round(content.clientWidth);
  const scrollerRectW = rectWidth(scroller.getBoundingClientRect());
  if (scrollerRectW > 0) return Math.round(scrollerRectW);
  return scroller.clientWidth > 0 ? Math.round(scroller.clientWidth) : 0;
}

function getBlockTag(el: Element): string {
  if (el.hasAttribute("data-code-block") || el.tagName.toLowerCase() === "pre") return "code";
  if (el.hasAttribute("data-local-media")) return "media";
  return el.tagName.toLowerCase();
}

function isInsideClosedDetails(el: Element, root: Element): boolean {
  let parent = el.parentElement;
  while (parent !== null && parent !== root) {
    if (parent.tagName.toLowerCase() === "details" && !parent.hasAttribute("open")) return true;
    parent = parent.parentElement;
  }
  return false;
}

function collectPassageBlocks(itemEl: Element): Element[] {
  const candidates = itemEl.querySelectorAll(PASSAGE_BLOCK_SELECTOR);
  const blocks: Element[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i]!;
    const ancestorCodeBlock = el.parentElement?.closest("[data-code-block]");
    if (
      ancestorCodeBlock !== null &&
      ancestorCodeBlock !== undefined &&
      itemEl.contains(ancestorCodeBlock)
    ) {
      continue;
    }
    const ancestorPre = el.parentElement?.closest("pre");
    if (ancestorPre !== null && ancestorPre !== undefined && itemEl.contains(ancestorPre)) {
      continue;
    }
    if (el instanceof HTMLElement && el.style.display === "none") continue;
    const hiddenAncestor = el.closest('[aria-hidden="true"]');
    if (hiddenAncestor !== null && itemEl.contains(hiddenAncestor)) continue;
    if (isInsideClosedDetails(el, itemEl)) continue;

    const rawTag = el.tagName.toLowerCase();
    if (
      (rawTag === "blockquote" || (rawTag === "details" && el.hasAttribute("open"))) &&
      el.querySelector(INNER_BLOCK_SELECTOR) !== null
    ) {
      continue;
    }
    if (rawTag === "li" && el.querySelector(LOOSE_LIST_CHILD_SELECTOR) !== null) {
      continue;
    }
    blocks.push(el);
  }
  return blocks;
}

function getExplicitCodeLineElements(codeBlockEl: Element): Element[] {
  const marked = codeBlockEl.querySelectorAll(EXPLICIT_CODE_LINE_SELECTOR);
  if (marked.length > 0) return Array.from(marked);
  if (codeBlockEl.hasAttribute("data-code-block")) {
    const rows = codeBlockEl.querySelectorAll("div.flex");
    const lineRows: Element[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.children.length === 2 && row.children[0]?.getAttribute("aria-hidden") === "true") {
        lineRows.push(row);
      }
    }
    if (lineRows.length > 0) return lineRows;
  }
  return [];
}

function extractExplicitLineText(lineEl: Element): string {
  if (lineEl.children.length === 2 && lineEl.children[0]?.getAttribute("aria-hidden") === "true") {
    return lineEl.children[1]?.textContent ?? "";
  }
  return lineEl.textContent ?? "";
}

function getCodeContentElement(codeBlockEl: Element): Element | null {
  return (
    codeBlockEl.querySelector("pre code") ??
    codeBlockEl.querySelector("pre") ??
    (codeBlockEl.tagName.toLowerCase() === "pre" ? codeBlockEl : null)
  );
}

function isVerticallyScrollableElement(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.scrollHeight <= el.clientHeight + 1 || el.clientHeight <= 0) return false;
  if (typeof globalThis.getComputedStyle !== "function") return false;
  const { overflowY } = getComputedStyle(el);
  return overflowY === "auto" || overflowY === "scroll";
}

function getBlockFingerprint(el: Element, tag: string): string | undefined {
  if (tag === "code") {
    const explicitLines = getExplicitCodeLineElements(el);
    if (explicitLines.length > 0) {
      for (const line of explicitLines) {
        const fp = normalizeFingerprint(extractExplicitLineText(line));
        if (fp !== undefined) return fp;
      }
    }
    const contentEl = getCodeContentElement(el);
    const raw = (contentEl?.textContent ?? el.textContent ?? "").replace(/\n$/u, "");
    for (const line of raw.split("\n")) {
      const fp = normalizeFingerprint(line);
      if (fp !== undefined) return fp;
    }
    return undefined;
  }
  return normalizeFingerprint(el.textContent);
}

function collectTextNodes(root: Element): Text[] {
  const nodes: Text[] = [];
  const doc = root.ownerDocument;
  if (typeof doc.createTreeWalker === "function") {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current !== null) {
      nodes.push(current as Text);
      current = walker.nextNode();
    }
    return nodes;
  }
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      nodes.push(node as Text);
      return;
    }
    for (let i = 0; i < node.childNodes.length; i += 1) {
      walk(node.childNodes[i]!);
    }
  };
  walk(root);
  return nodes;
}

interface TextLinePosition {
  readonly node: Text;
  readonly offset: number;
  readonly endOffset: number;
}

function collectTextLinePositions(root: Element): Array<TextLinePosition | null> {
  const nodes = collectTextNodes(root);
  const positions: Array<TextLinePosition | null> = [];
  let needLineStart = true;

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const value = node.nodeValue ?? "";
    let offset = 0;
    while (offset < value.length) {
      if (needLineStart) {
        const ch = value[offset];
        positions.push({
          node,
          offset,
          endOffset: ch === "\n" ? offset + 1 : Math.min(value.length, offset + 1),
        });
        needLineStart = false;
      }
      const nl = value.indexOf("\n", offset);
      if (nl === -1) break;
      offset = nl + 1;
      needLineStart = true;
    }
  }
  return positions;
}

// Measures a specific 0-based line inside raw/highlighted code using a DOM Range when supported.
function measureTextLineRect(
  doc: Document,
  positions: ReadonlyArray<TextLinePosition | null>,
  lineIndex: number,
): DOMRect | null {
  if (typeof doc.createRange !== "function") return null;
  const pos = positions[lineIndex];
  if (!pos) return null;
  const range = doc.createRange();
  if (typeof range.getBoundingClientRect !== "function") return null;
  range.setStart(pos.node, pos.offset);
  range.setEnd(pos.node, pos.endOffset);
  const rect = range.getBoundingClientRect();
  return rectHeight(rect) > 0 ? rect : null;
}

function findFirstVisibleElement(elements: ReadonlyArray<Element>, viewportTop: number): number {
  if (elements.length <= 32) {
    for (let i = 0; i < elements.length; i += 1) {
      const rect = elements[i]!.getBoundingClientRect();
      if (rectHeight(rect) > 0 && rect.bottom > viewportTop) return i;
    }
    return elements.length;
  }
  let low = 0;
  let high = elements.length - 1;
  let firstVisible = elements.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const rect = elements[mid]!.getBoundingClientRect();
    if (rect.bottom > viewportTop) {
      firstVisible = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return firstVisible;
}

function captureCodeLineAnchor(
  codeBlockEl: Element,
  viewportTop: number,
): Partial<PassageBlockAnchor> | undefined {
  const contentEl = getCodeContentElement(codeBlockEl);
  if (contentEl !== null && isVerticallyScrollableElement(contentEl)) return undefined;
  if (isVerticallyScrollableElement(codeBlockEl)) return undefined;

  const explicitLines = getExplicitCodeLineElements(codeBlockEl);
  if (explicitLines.length > 0) {
    let idx = findFirstVisibleElement(explicitLines, viewportTop);
    if (idx >= explicitLines.length) idx = explicitLines.length - 1;
    const lineEl = explicitLines[idx]!;
    const lineRect = lineEl.getBoundingClientRect();
    const lineH = rectHeight(lineRect);
    if (lineH > 0) {
      const lineOffsetPx = Math.round(lineRect.top - viewportTop);
      const lineProgress =
        lineRect.top < viewportTop ? clamp01((viewportTop - lineRect.top) / lineH) : 0;
      const lineFp = normalizeFingerprint(extractExplicitLineText(lineEl));
      return {
        codeLineIndex: idx,
        codeLineOffsetPx: lineOffsetPx,
        codeLineProgress: lineProgress,
        codeLineHeightPx: Math.round(lineH),
        codeLineCount: explicitLines.length,
        ...(lineFp !== undefined && { codeLineFingerprint: lineFp }),
      };
    }
  }

  if (contentEl === null) return undefined;
  const rawText = (contentEl.textContent ?? "").replace(/\n$/u, "");
  if (rawText.length === 0) return undefined;
  const lines = rawText.split("\n");
  const lineCount = lines.length;

  // Prefer Range measurement in real browsers so wrapped lines keep exact visual coordinates.
  const linePositions = collectTextLinePositions(contentEl);
  const doc = contentEl.ownerDocument;
  let firstMeasuredLine = -1;
  for (let probe = 0; probe < linePositions.length && probe < 3; probe += 1) {
    if (measureTextLineRect(doc, linePositions, probe) !== null) {
      firstMeasuredLine = probe;
      break;
    }
  }
  if (firstMeasuredLine !== -1) {
    let low = firstMeasuredLine;
    let high = Math.min(lineCount, linePositions.length) - 1;
    let firstVisible = high;
    let matchedRect: DOMRect | null = null;
    while (low <= high) {
      const mid = (low + high) >> 1;
      let probe = mid;
      let rect = measureTextLineRect(doc, linePositions, probe);
      while (rect === null && probe < high) {
        probe += 1;
        rect = measureTextLineRect(doc, linePositions, probe);
      }
      if (rect === null) {
        high = mid - 1;
        continue;
      }
      if (rect.bottom > viewportTop) {
        firstVisible = probe;
        matchedRect = rect;
        high = mid - 1;
      } else {
        low = probe + 1;
      }
    }
    if (matchedRect !== null) {
      const lineH = rectHeight(matchedRect);
      const lineOffsetPx = Math.round(matchedRect.top - viewportTop);
      const lineProgress =
        matchedRect.top < viewportTop && lineH > 0
          ? clamp01((viewportTop - matchedRect.top) / lineH)
          : 0;
      const lineFp = normalizeFingerprint(lines[firstVisible]);
      return {
        codeLineIndex: firstVisible,
        codeLineOffsetPx: lineOffsetPx,
        codeLineProgress: lineProgress,
        codeLineHeightPx: Math.round(lineH),
        codeLineCount: lineCount,
        ...(lineFp !== undefined && { codeLineFingerprint: lineFp }),
      };
    }
  }

  const codeRect = contentEl.getBoundingClientRect();
  const codeH = rectHeight(codeRect);
  if (codeH <= 0) return undefined;
  const estLineH = codeH / lineCount;
  const offsetIntoCode = viewportTop - codeRect.top;
  if (offsetIntoCode <= 0) {
    const lineFp = normalizeFingerprint(lines[0]);
    return {
      codeLineIndex: 0,
      codeLineOffsetPx: Math.round(codeRect.top - viewportTop),
      codeLineProgress: 0,
      codeLineHeightPx: Math.round(estLineH),
      codeLineCount: lineCount,
      ...(lineFp !== undefined && { codeLineFingerprint: lineFp }),
    };
  }
  const codeLineIndex = Math.min(lineCount - 1, Math.max(0, Math.floor(offsetIntoCode / estLineH)));
  const lineTop = codeRect.top + codeLineIndex * estLineH;
  const lineFp = normalizeFingerprint(lines[codeLineIndex]);
  return {
    codeLineIndex,
    codeLineOffsetPx: Math.round(lineTop - viewportTop),
    codeLineProgress: clamp01((viewportTop - lineTop) / estLineH),
    codeLineHeightPx: Math.round(estLineH),
    codeLineCount: lineCount,
    ...(lineFp !== undefined && { codeLineFingerprint: lineFp }),
  };
}

function captureBlockAnchor(itemEl: Element, viewportTop: number): PassageBlockAnchor | undefined {
  const blocks = collectPassageBlocks(itemEl);
  if (blocks.length === 0) return undefined;

  let index = findFirstVisibleElement(blocks, viewportTop);
  if (index >= blocks.length) {
    const lastIdx = blocks.length - 1;
    const lastRect = blocks[lastIdx]!.getBoundingClientRect();
    if (rectHeight(lastRect) <= 0 || viewportTop - lastRect.bottom > TRAILING_BLOCK_SNAP_PX) {
      return undefined;
    }
    index = lastIdx;
  }

  const blockEl = blocks[index]!;
  const blockRect = blockEl.getBoundingClientRect();
  const blockH = rectHeight(blockRect);
  if (blockH <= 0) return undefined;

  const tag = getBlockTag(blockEl);
  const offsetPx = Math.round(blockRect.top - viewportTop);
  const progress =
    blockRect.top < viewportTop ? clamp01((viewportTop - blockRect.top) / blockH) : 0;
  const textFingerprint = getBlockFingerprint(blockEl, tag);
  const codeLine = tag === "code" ? captureCodeLineAnchor(blockEl, viewportTop) : undefined;

  return {
    index,
    tag,
    offsetPx,
    progress,
    heightPx: Math.round(blockH),
    ...(textFingerprint !== undefined && { textFingerprint }),
    ...codeLine,
  };
}

function findVisibleAnchorItem(
  scroller: HTMLElement,
  content: HTMLElement,
): { readonly element: Element; readonly itemKey: string; readonly rect: DOMRect } | null {
  const children = content.children;
  if (children.length === 0) return null;
  const viewportTop = scroller.getBoundingClientRect().top;

  let low = 0;
  let high = children.length - 1;
  let firstVisible = children.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (children[mid]!.getBoundingClientRect().bottom > viewportTop) {
      firstVisible = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  for (let index = firstVisible; index < children.length; index += 1) {
    const child = children[index]!;
    const itemKey = child.getAttribute(SCROLL_ANCHOR_ATTRIBUTE);
    if (itemKey) {
      const rect = child.getBoundingClientRect();
      if (rectHeight(rect) > 0 || rect.bottom > viewportTop) {
        return { element: child, itemKey, rect };
      }
      continue;
    }
    // Support wrapped anchor containers while keeping O(log n) fast path for direct children.
    const nested = child.querySelectorAll(`[${SCROLL_ANCHOR_ATTRIBUTE}]`);
    for (let j = 0; j < nested.length; j += 1) {
      const el = nested[j]!;
      const nestedKey = el.getAttribute(SCROLL_ANCHOR_ATTRIBUTE);
      if (!nestedKey) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom > viewportTop && rectHeight(rect) > 0) {
        return { element: el, itemKey: nestedKey, rect };
      }
    }
  }

  // If scrolled into bottom padding past the last item, anchor to the last measurable item.
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]!;
    const itemKey = child.getAttribute(SCROLL_ANCHOR_ATTRIBUTE);
    if (itemKey) {
      const rect = child.getBoundingClientRect();
      if (rectHeight(rect) > 0) return { element: child, itemKey, rect };
    }
  }

  return null;
}

export function capturePassageAnchor(
  scroller: HTMLElement,
  content: HTMLElement,
): PassageAnchor | null {
  const found = findVisibleAnchorItem(scroller, content);
  if (found === null) return null;

  const viewportTop = scroller.getBoundingClientRect().top;
  const offsetPx = Math.round(found.rect.top - viewportTop);
  const itemH = rectHeight(found.rect);
  const itemProgress =
    found.rect.top < viewportTop && itemH > 0
      ? clamp01((viewportTop - found.rect.top) / itemH)
      : undefined;
  const contentWidthPx = measureContentWidth(scroller, content);
  const block = captureBlockAnchor(found.element, viewportTop);

  return {
    itemKey: found.itemKey,
    offsetPx,
    ...(itemProgress !== undefined && { itemProgress }),
    ...(itemH > 0 && { itemHeightPx: Math.round(itemH) }),
    ...(contentWidthPx > 0 && { contentWidthPx }),
    ...(block !== undefined && { block }),
  };
}

function resolveTargetOffset(
  offsetPx: number,
  progress: number | undefined,
  capturedHeightPx: number | undefined,
  currentHeightPx: number,
  allowProportionalScale: boolean,
): number {
  if (
    offsetPx < 0 &&
    progress !== undefined &&
    capturedHeightPx !== undefined &&
    capturedHeightPx > 0 &&
    currentHeightPx > 0 &&
    Math.abs(currentHeightPx - capturedHeightPx) >= 1 &&
    (allowProportionalScale || -offsetPx >= currentHeightPx)
  ) {
    return -Math.round(clamp01(progress) * currentHeightPx);
  }
  return offsetPx;
}

function resolvePassageBlock(
  blocks: ReadonlyArray<Element>,
  target: PassageBlockAnchor,
): Element | null {
  if (blocks.length === 0) return null;
  const atIndex = blocks[target.index];
  if (atIndex !== undefined && getBlockTag(atIndex) === target.tag) {
    if (
      target.textFingerprint === undefined ||
      getBlockFingerprint(atIndex, target.tag) === target.textFingerprint
    ) {
      return atIndex;
    }
  }

  if (target.textFingerprint !== undefined) {
    let bestEl: Element | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < blocks.length; i += 1) {
      const candidate = blocks[i]!;
      if (getBlockTag(candidate) !== target.tag) continue;
      if (getBlockFingerprint(candidate, target.tag) !== target.textFingerprint) continue;
      const distance = Math.abs(i - target.index);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestEl = candidate;
      }
    }
    if (bestEl !== null) return bestEl;
  }

  return atIndex !== undefined && getBlockTag(atIndex) === target.tag ? atIndex : null;
}

function resolveMatchingLineIndex(
  lineCount: number,
  desiredIndex: number,
  fingerprint: string | undefined,
  readLineText: (index: number) => string,
): number {
  const clamped = Math.min(Math.max(0, desiredIndex), lineCount - 1);
  if (fingerprint === undefined) return clamped;
  if (normalizeFingerprint(readLineText(clamped)) === fingerprint) return clamped;
  let bestIdx = clamped;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < lineCount; i += 1) {
    if (normalizeFingerprint(readLineText(i)) !== fingerprint) continue;
    const distance = Math.abs(i - desiredIndex);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function computeCodeLineScrollDelta(
  codeBlockEl: Element,
  viewportTop: number,
  target: PassageBlockAnchor,
  widthChanged: boolean,
): number | null {
  if (target.codeLineIndex === undefined || target.codeLineOffsetPx === undefined) return null;
  const contentEl = getCodeContentElement(codeBlockEl);
  if (contentEl !== null && isVerticallyScrollableElement(contentEl)) return null;
  if (isVerticallyScrollableElement(codeBlockEl)) return null;

  const explicitLines = getExplicitCodeLineElements(codeBlockEl);
  if (explicitLines.length > 0) {
    const lineIdx = resolveMatchingLineIndex(
      explicitLines.length,
      target.codeLineIndex,
      target.codeLineFingerprint,
      (i) => extractExplicitLineText(explicitLines[i]!),
    );
    const lineRect = explicitLines[lineIdx]!.getBoundingClientRect();
    const lineH = rectHeight(lineRect);
    if (lineH > 0) {
      const desiredOffset = resolveTargetOffset(
        target.codeLineOffsetPx,
        target.codeLineProgress,
        target.codeLineHeightPx,
        lineH,
        widthChanged,
      );
      return lineRect.top - viewportTop - desiredOffset;
    }
  }

  if (contentEl === null) return null;
  const rawText = (contentEl.textContent ?? "").replace(/\n$/u, "");
  if (rawText.length === 0) return null;
  const lines = rawText.split("\n");
  const lineIdx = resolveMatchingLineIndex(
    lines.length,
    target.codeLineIndex,
    target.codeLineFingerprint,
    (i) => lines[i] ?? "",
  );

  const linePositions = collectTextLinePositions(contentEl);
  const rangeRect = measureTextLineRect(contentEl.ownerDocument, linePositions, lineIdx);
  if (rangeRect !== null) {
    const lineH = rectHeight(rangeRect);
    const desiredOffset = resolveTargetOffset(
      target.codeLineOffsetPx,
      target.codeLineProgress,
      target.codeLineHeightPx,
      lineH,
      widthChanged,
    );
    return rangeRect.top - viewportTop - desiredOffset;
  }

  const codeRect = contentEl.getBoundingClientRect();
  const codeH = rectHeight(codeRect);
  if (codeH <= 0) return null;
  const estLineH = codeH / lines.length;
  const lineTop = codeRect.top + lineIdx * estLineH;
  const desiredOffset = resolveTargetOffset(
    target.codeLineOffsetPx,
    target.codeLineProgress,
    target.codeLineHeightPx,
    estLineH,
    widthChanged,
  );
  return lineTop - viewportTop - desiredOffset;
}

export function computePassageScrollDelta(
  scroller: HTMLElement,
  content: HTMLElement,
  anchorEl: Element,
  anchor: PassageAnchor,
): number {
  const viewportTop = scroller.getBoundingClientRect().top;
  const currentWidth = measureContentWidth(scroller, content);
  const widthChanged =
    anchor.contentWidthPx !== undefined &&
    anchor.contentWidthPx > 0 &&
    currentWidth > 0 &&
    Math.abs(currentWidth - anchor.contentWidthPx) >= 1;

  if (anchor.block !== undefined) {
    const blocks = collectPassageBlocks(anchorEl);
    const blockEl = resolvePassageBlock(blocks, anchor.block);
    if (blockEl !== null) {
      const blockRect = blockEl.getBoundingClientRect();
      const blockH = rectHeight(blockRect);
      if (blockH > 0) {
        if (anchor.block.tag === "code") {
          const codeDelta = computeCodeLineScrollDelta(
            blockEl,
            viewportTop,
            anchor.block,
            widthChanged,
          );
          if (codeDelta !== null) return codeDelta;
        }
        const desiredOffset = resolveTargetOffset(
          anchor.block.offsetPx,
          anchor.block.progress,
          anchor.block.heightPx,
          blockH,
          widthChanged,
        );
        return blockRect.top - viewportTop - desiredOffset;
      }
    }
  }

  const itemRect = anchorEl.getBoundingClientRect();
  const itemH = rectHeight(itemRect);
  const desiredOffset = resolveTargetOffset(
    anchor.offsetPx,
    anchor.itemProgress,
    anchor.itemHeightPx,
    itemH,
    widthChanged,
  );
  return itemRect.top - viewportTop - desiredOffset;
}
