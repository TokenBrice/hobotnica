// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { SaxesParser } from "saxes";
import * as Yauzl from "yauzl";

const MAX_INPUT = 16 * 1024 * 1024;
const MAX_EXPANDED = 32 * 1024 * 1024;
const MAX_OUTPUT = 1_000_000;
const CELL_START = Symbol("cell-start");
const CELL_END = Symbol("cell-end");
const PARAGRAPH_START = Symbol("paragraph-start");
const MARKUP_COMPATIBILITY_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006";
type TextPart = string | typeof CELL_START | typeof CELL_END | typeof PARAGRAPH_START;

const TRUNCATED = "\n\n[Extracted text truncated at document extraction limits.]";
// Skip tracked deletions and moves, field codes, phonetic guides and layout properties.
const HIDDEN = new Set([
  "rPh",
  "delText",
  "moveFrom",
  "instrText",
  "delInstrText",
  "pPr",
  "positionH",
  "positionV",
  "sizeRelH",
  "sizeRelV",
  "fldData",
]);

// @effect-diagnostics-next-line extendsNativeError:off -- this worker loads no Effect runtime; Truncation is a local throw sentinel.
class Truncation extends Error {}

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: Array<XmlNode | string>;
  hasText?: boolean;
  hasTextChoice?: boolean;
  markupCompatibility?: boolean;
  hasSelectedChoice?: boolean;
}

function xml(source: string, extension: string): XmlNode {
  const root: XmlNode = { name: "root", attrs: {}, children: [] };
  const stack = [root];
  let nodes = 0;
  const parser = new SaxesParser();
  parser.on("opentag", (tag) => {
    if (++nodes > 200_000 || stack.length > 128) throw new Truncation("XML structure limit");
    const node: XmlNode = {
      name: tag.name.split(":").at(-1)!,
      attrs: Object.fromEntries(
        Object.entries(tag.attributes).flatMap(([key, value]) => [
          [key, String(value)],
          [key.split(":").at(-1)!, String(value)],
        ]),
      ),
      children: [],
    };
    stack.at(-1)!.children.push(node);
    stack.push(node);
    if (node.name === "AlternateContent" || node.name === "Choice") {
      const colon = tag.name.lastIndexOf(":");
      const binding = colon === -1 ? "xmlns" : `xmlns:${tag.name.slice(0, colon)}`;
      if (
        stack.findLast((ancestor) => Object.hasOwn(ancestor.attrs, binding))?.attrs[binding] ===
        MARKUP_COMPATIBILITY_NS
      )
        node.markupCompatibility = true;
    }
  });
  parser.on("closetag", () => {
    const node = stack.pop()!;
    const parent = stack.at(-1)!;
    const isCompatibilityChoice =
      node.name === "Choice" &&
      node.markupCompatibility &&
      parent.name === "AlternateContent" &&
      parent.markupCompatibility;
    if (
      (extension === ".docx" && node.name === "del") ||
      (extension === ".docx" &&
        node.name === "r" &&
        children(node)
          .flatMap((child) => (child.name === "rPr" ? children(child) : []))
          .some(
            (prop) => prop.name === "vanish" && ["true", "1", "on"].includes(prop.attrs.val ?? "1"),
          )) ||
      (extension === ".pptx" &&
        node.name === "timing" &&
        stack.every((ancestor) =>
          ["root", "sld", "AlternateContent", "Choice", "Fallback"].includes(ancestor.name),
        )) ||
      (isCompatibilityChoice && parent.hasSelectedChoice)
    ) {
      parent.children.pop();
      return;
    }
    if (node.name === "Fallback" && !retainCompatibilityFallback(parent, node)) return;
    if (HIDDEN.has(node.name) || (!node.hasText && node.name !== "noBreakHyphen")) return;
    parent.hasText = true;
    if (node.name === "Choice") parent.hasTextChoice = true;
    if (isCompatibilityChoice) {
      parent.hasSelectedChoice = true;
      parent.children = parent.children.filter(
        (child) =>
          child === node ||
          typeof child === "string" ||
          !(child.name === "Choice" && child.markupCompatibility),
      );
    }
  });
  const text = (value: string) => {
    const node = stack.at(-1)!;
    node.children.push(value);
    if (value.trim() !== "") node.hasText = true;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.write(source).close();
  return root;
}

const children = (node: XmlNode | undefined) =>
  node?.children.filter((child): child is XmlNode => typeof child !== "string") ?? [];

function slideRelationshipId(slide: XmlNode, inheritedAttributes: XmlNode["attrs"]) {
  for (const [name, value] of Object.entries(slide.attrs)) {
    if (!name.endsWith(":id")) continue;
    const binding = `xmlns:${name.slice(0, -3)}`;
    const namespace = slide.attrs[binding] ?? inheritedAttributes[binding];
    if (
      namespace === "http://schemas.openxmlformats.org/officeDocument/2006/relationships" ||
      namespace === "http://purl.oclc.org/ooxml/officeDocument/relationships"
    )
      return value;
  }
  return slide.attrs["r:id"] ?? slide.attrs.id;
}

function retainCompatibilityFallback(parent: XmlNode, fallback: XmlNode): boolean {
  // Markup-compatibility fallbacks repeat their mc:Choice content, e.g. Word text boxes.
  // Keep one when no Choice carries text, such as a chart with a VML caption.
  if (parent.hasTextChoice) {
    parent.children.pop();
    return false;
  }
  if (fallback.hasText || hasInlineTab(fallback, ["tab", "ptab"])) {
    parent.children = parent.children.filter(
      (child) =>
        typeof child === "string" || child.name !== "Choice" || !hasInlineTab(child, ["ptab"]),
    );
  }
  return true;
}

function hasInlineTab(node: XmlNode, names: readonly string[]): boolean {
  return (
    !HIDDEN.has(node.name) &&
    (names.includes(node.name) || children(node).some((child) => hasInlineTab(child, names)))
  );
}
function* all(node: XmlNode, name: string, skip: readonly string[] = []): Generator<XmlNode, void> {
  for (const child of children(node)) {
    if (child.name === name) yield child;
    else if (!skip.includes(child.name)) yield* all(child, name, skip);
  }
}
function* text(node: XmlNode): Generator<TextPart, void> {
  if (HIDDEN.has(node.name)) return;
  // Word text boxes hold their own paragraphs inside the anchoring paragraph.
  if (node.name === "txbxContent") yield* paragraphs(node);
  else if (["tab", "ptab"].includes(node.name)) yield "\t";
  else if (["br", "cr"].includes(node.name)) yield "\n";
  else if (node.name === "noBreakHyphen") yield "\u2011";
  else
    for (const child of node.children) {
      if (typeof child === "string") yield child;
      else yield* text(child);
    }
}
// SpreadsheetML `t` and `v` values are ST_Xstring: `_xHHHH_` is one UTF-16 code unit, and an
// escaped lead underscore (`_x005F_xHHHH_`) keeps the literal `_xHHHH_`. Decoded in one pass.
function* xstringText(node: XmlNode): Generator<string, void> {
  if (HIDDEN.has(node.name)) return;
  if (node.name !== "t" && node.name !== "v") {
    for (const child of children(node)) yield* xstringText(child);
    return;
  }
  yield node.children
    .filter((child) => typeof child === "string")
    .join("")
    .replaceAll(
      /_x005[Ff]_(x[\dA-Fa-f]{4}_)|_x([\dA-Fa-f]{4})_/g,
      (_, literal?: string, hex?: string) =>
        literal ? `_${literal}` : String.fromCharCode(Number.parseInt(hex!, 16)),
    );
}
function* paragraphs(node: XmlNode): Generator<TextPart, void> {
  if (HIDDEN.has(node.name)) return;
  for (const child of node.children) {
    if (typeof child === "string") yield child;
    else if (["br", "cr"].includes(child.name)) yield "\n";
    else if (child.name === "tbl") yield* table(child);
    else if (child.name === "p") {
      yield PARAGRAPH_START;
      const style =
        all(child, "pStyle", ["pPrChange", "txbxContent"]).next().value?.attrs.val ?? "";
      const level = Number(style.match(/^Heading([1-6])$/i)?.[1]) || 0;
      if (level) yield `${"#".repeat(level)} `;
      yield* text(child);
      yield "\n";
    } else yield* paragraphs(child);
  }
}
// A notes page also holds the slide image, slide number, date, header and footer placeholders.
const NOTES_PAGE_PLACEHOLDERS = new Set(["sldImg", "sldNum", "dt", "hdr", "ftr"]);
const isNotesPagePlaceholder = (node: XmlNode) =>
  node.name === "sp" && NOTES_PAGE_PLACEHOLDERS.has(all(node, "ph").next().value?.attrs.type ?? "");
function withoutNotesPagePlaceholders(node: XmlNode): XmlNode {
  return {
    ...node,
    children: node.children
      .filter((child) => typeof child === "string" || !isNotesPagePlaceholder(child))
      .map((child) => (typeof child === "string" ? child : withoutNotesPagePlaceholders(child))),
  };
}
function* inCell(parts: Iterable<TextPart>): Generator<TextPart, void> {
  yield CELL_START;
  yield* parts;
  yield CELL_END;
}
function hasCellText(cell: XmlNode): boolean {
  if (cell.name === "noBreakHyphen") return true;
  if (HIDDEN.has(cell.name)) return false;
  return cell.children.some((child) =>
    typeof child === "string" ? !!child.trim() : hasCellText(child),
  );
}
function* table(node: XmlNode): Generator<TextPart, void> {
  let rowCount = 0;
  for (const row of all(node, "tr")) {
    // Word nests a cell inside w:sdt when a content control wraps the whole cell.
    const cells = [...all(row, "tc")];
    while (cells.length && !hasCellText(cells.at(-1)!)) cells.pop();
    if (!cells.length) continue;
    if (++rowCount > 10_000) throw new Truncation("Row limit");
    // Word emits no cells for the grid columns w:gridBefore skips at the start of a row.
    const trPr = children(row).find((c) => c.name === "trPr");
    const before = children(trPr).find((c) => c.name === "gridBefore")?.attrs.val;
    let column = before ? Math.max(0, Number.parseInt(before, 10) || 0) : 0;
    let gap = column;
    for (const cell of cells) {
      // Word emits no cell for columns covered by w:gridSpan; pad before the next cell.
      const tcPr = children(cell).find((c) => c.name === "tcPr");
      const val = children(tcPr).find((c) => c.name === "gridSpan")?.attrs.val;
      const span = val ? Math.max(1, Number.parseInt(val, 10) || 1) : 1;
      column += span;
      if (column > 512) throw new Truncation("Column limit");
      if (gap) yield "\t".repeat(gap);
      gap = span;
      yield* inCell(paragraphs(cell));
    }
    yield "\n";
  }
}

async function archive(path: string): Promise<Map<string, string>> {
  const zip = await new Promise<Yauzl.ZipFile>((resolve, reject) =>
    Yauzl.open(
      path,
      { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (error, result) => (error || !result ? reject(error) : resolve(result)),
    ),
  );
  const files = new Map<string, string>();
  let expanded = 0;
  let count = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry: Yauzl.Entry) => {
        if (++count > 2048 || zip.entryCount > 2048) {
          reject(new Truncation("Archive limit"));
          return;
        }
        if (entry.generalPurposeBitFlag & 1) {
          reject(new Error("Encrypted archive"));
          return;
        }
        if (!/\.(xml|rels)$/i.test(entry.fileName)) {
          zip.readEntry();
          return;
        }
        if (
          entry.uncompressedSize > MAX_EXPANDED ||
          entry.uncompressedSize > Math.max(1024, entry.compressedSize * 200)
        ) {
          reject(new Truncation("Archive limit"));
          return;
        }
        expanded += entry.uncompressedSize;
        if (expanded > MAX_EXPANDED) {
          reject(new Truncation("Expanded byte limit"));
          return;
        }
        zip.openReadStream(entry, (error, stream) => {
          if (error || !stream) {
            reject(error);
            return;
          }
          const buffers: Buffer[] = [];
          let size = 0;
          stream.on("error", reject);
          stream.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > entry.uncompressedSize || size > MAX_EXPANDED) {
              stream.destroy(new Truncation("Entry byte limit"));
              return;
            }
            buffers.push(chunk);
          });
          stream.on("end", () => {
            const data = Buffer.concat(buffers);
            // XML's BOM and initial '<' bytes distinguish both UTF-16 byte orders.
            const encoding =
              (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0x3c && data[1] === 0)
                ? "utf-16le"
                : (data[0] === 0xfe && data[1] === 0xff) || (data[0] === 0 && data[1] === 0x3c)
                  ? "utf-16be"
                  : "utf-8";
            files.set(entry.fileName, new TextDecoder(encoding).decode(data));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return files;
}

async function* document(path: string, extension: string): AsyncGenerator<TextPart, void> {
  if ((await NodeFSP.stat(path)).size > MAX_INPUT) throw new Truncation("Input byte limit");
  const files = await archive(path);
  // OPC part names compare case-insensitively for ASCII letters; exact names win.
  const foldAscii = (name: string) => name.replaceAll(/[A-Z]/gu, (char) => char.toLowerCase());
  const folded = new Map<string, string>();
  for (const name of files.keys())
    if (!folded.has(foldAscii(name))) folded.set(foldAscii(name), name);
  const part = (name: string) => (files.has(name) ? name : (folded.get(foldAscii(name)) ?? name));
  const has = (name: string) => files.has(part(name));
  const notes: string[] = [];
  const skip = (name: string) =>
    notes.push(`\n[Skipped document part: ${name} (missing or invalid XML).]\n`);
  const read = (name: string): XmlNode => {
    try {
      const data = files.get(part(name));
      if (!data) throw new Error("Missing document part");
      return xml(data, extension);
    } catch (error) {
      if (error instanceof Truncation) throw error;
      skip(name);
      return { name: "root", attrs: {}, children: [] };
    }
  };
  const partRels = (name: string) =>
    NodePath.posix.join(
      NodePath.posix.dirname(name),
      "_rels",
      `${NodePath.posix.basename(name)}.rels`,
    );
  const relations = (name: string) =>
    new Map(
      [...all(read(name), "Relationship")]
        .filter((rel) => rel.attrs.TargetMode !== "External")
        .map((rel) => [rel.attrs.Id, rel.attrs]),
    );
  // The package relationship names the main part; Word for the web saves word/document2.xml.
  const mainPart = (fallback: string) => {
    const target = has("_rels/.rels")
      ? [...all(read("_rels/.rels"), "Relationship")].find(
          (rel) =>
            rel.attrs.Type?.endsWith("/officeDocument") && rel.attrs.TargetMode !== "External",
        )?.attrs.Target
      : undefined;
    const main = target && NodePath.posix.normalize(target).replace(/^\//, "");
    return main && has(main) ? main : fallback;
  };
  if (extension === ".docx") {
    yield* paragraphs(read(mainPart("word/document.xml")));
  } else if (extension === ".xlsx") {
    const workbookPath = mainPart("xl/workbook.xml");
    const workbookDir = NodePath.posix.dirname(workbookPath);
    const resolveWorkbookPart = (target: string) =>
      NodePath.posix.resolve(`/${workbookDir}`, target).slice(1);
    const workbook = read(workbookPath);
    const rels = relations(partRels(workbookPath));
    const workbookRelations = [...rels.values()];
    const workbookPartPath = (part: string) => {
      const target = workbookRelations.find((rel) => rel.Type?.endsWith(`/${part}`))?.Target;
      return resolveWorkbookPart(target || `${part}.xml`);
    };
    const dateSystem = ["1", "true"].includes(
      all(workbook, "workbookPr").next().value?.attrs.date1904 ?? "",
    )
      ? "1904"
      : "1900";
    const stylesPath = workbookPartPath("styles");
    const styles = has(stylesPath) ? read(stylesPath) : undefined;
    const customFormats = new Map(
      styles
        ? [...all(styles, "numFmt")].map((node) => [node.attrs.numFmtId, node.attrs.formatCode])
        : [],
    );
    const cellFormats = styles ? all(styles, "cellXfs").next().value : undefined;
    const formats = cellFormats ? children(cellFormats) : [];
    const sharedPath = workbookPartPath("sharedStrings");
    const strings = has(sharedPath) ? [...all(read(sharedPath), "si")] : [];
    const populatedStrings = strings.map(hasCellText);
    for (const sheet of all(workbook, "sheet")) {
      yield `\n## Sheet: ${sheet.attrs.name}\n`;
      const target = rels.get(sheet.attrs["r:id"] ?? sheet.attrs.id)?.Target;
      if (!target) {
        skip(`sheet relationship ${sheet.attrs.name}`);
        continue;
      }
      const name = resolveWorkbookPart(target);
      const populated = (cell: XmlNode) => {
        const value = all(cell, "v").next().value;
        if (cell.attrs.t === "s") {
          const raw = value?.children.find((child) => typeof child === "string")?.trim();
          return !!raw && !!populatedStrings[Number(raw)];
        }
        if (cell.attrs.t === "inlineStr") return hasCellText(cell);
        if (value && hasCellText(value)) return true;
        for (const formula of all(cell, "f")) if (hasCellText(formula)) return true;
        return false;
      };
      let rowCount = 0;
      for (const row of all(read(name), "row")) {
        const cells: Array<XmlNode | undefined> = [];
        let nextColumn = 0;
        let columnsTruncated = false;
        for (const cell of children(row).filter((node) => node.name === "c")) {
          const letters = cell.attrs.r?.match(/^[A-Z]+/)?.[0];
          const column = letters
            ? [...letters].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0) - 1
            : nextColumn;
          nextColumn = column + 1;
          if (!populated(cell)) continue;
          if (column >= 512) {
            columnsTruncated = true;
            continue;
          }
          cells[column] = cell;
        }
        if (!cells.length && !columnsTruncated) continue;
        if (++rowCount > 10_000) throw new Truncation("Row limit");
        for (const [column, cell] of cells.entries()) {
          if (column) yield "\t";
          if (!cell) continue;
          const value = all(cell, "v").next().value;
          const raw = value?.children.find((child) => typeof child === "string") ?? "";
          if (cell.attrs.t === "s") {
            const shared = strings[Number(raw)];
            if (shared) yield* inCell(xstringText(shared));
          } else if (cell.attrs.t === "inlineStr") yield* inCell(xstringText(cell));
          else if (cell.attrs.t === "b" && (raw.trim() === "0" || raw.trim() === "1"))
            yield* inCell([raw.trim() === "1" ? "true" : "false"]);
          else {
            if (value && hasCellText(value)) yield* inCell(xstringText(value));
            else for (const formula of all(cell, "f")) yield* inCell(text(formula));
            const formatId = formats[Number(cell.attrs.s ?? 0)]?.attrs.numFmtId;
            const format = formatId ? customFormats.get(formatId) : undefined;
            if (
              (cell.attrs.t === undefined || cell.attrs.t === "n") &&
              raw.trim() &&
              formatId &&
              formatId !== "0"
            )
              yield ` [Excel numFmtId=${formatId}${format ? `; format=${format}` : ""}; date system ${dateSystem}]`;
          }
        }
        yield "\n";
        if (columnsTruncated) throw new Truncation("Column limit");
      }
    }
  } else if (extension === ".pptx") {
    const presentationPath = mainPart("ppt/presentation.xml");
    const presentationDir = NodePath.posix.dirname(presentationPath);
    const rels = relations(partRels(presentationPath));
    const [presentation] = children(read(presentationPath));
    const slideList = children(presentation).find((node) => node.name === "sldIdLst");
    const inheritedAttributes = { ...presentation?.attrs, ...slideList?.attrs };
    let index = 0;
    for (const slide of children(slideList).filter((node) => node.name === "sldId")) {
      yield `\n\n## Slide ${++index}\n`;
      const target = rels.get(slideRelationshipId(slide, inheritedAttributes))?.Target;
      if (!target) {
        skip(`slide relationship ${index}`);
        continue;
      }
      const name = NodePath.posix.resolve(`/${presentationDir}`, target).slice(1);
      yield* paragraphs(read(name));
      const slideRels = partRels(name);
      if (!has(slideRels)) continue;
      for (const rel of all(read(slideRels), "Relationship")) {
        const target = rel.attrs.Target;
        if (
          !rel.attrs.Type?.endsWith("/notesSlide") ||
          rel.attrs.TargetMode === "External" ||
          !target
        )
          continue;
        const notesPage = withoutNotesPagePlaceholders(
          read(
            target.startsWith("/")
              ? target.slice(1)
              : NodePath.posix.join(NodePath.posix.dirname(name), target),
          ),
        );
        if (!hasCellText(notesPage)) continue;
        yield "Notes:\n";
        yield* paragraphs(notesPage);
      }
    }
  } else throw new Error("Unsupported document");
  yield* notes;
}

// Undefined when the text holds only spaces and tabs, so the line state carries over.
function endsMidLine(text: string) {
  let index = text.length - 1;
  while (text[index] === " " || text[index] === "\t") index--;
  return index < 0 ? undefined : text[index] !== "\n";
}

export async function extractDocumentText(path: string, extension: string): Promise<string> {
  let result = "";
  let remaining = MAX_OUTPUT;
  let cellDepth = 0;
  let started = false;
  let space = false;
  let midLine = false;
  let pendingBreak: string | undefined;
  let truncated = false;
  try {
    // Charge raw text before normalization so repeated whitespace also exhausts the budget.
    for await (const part of document(path, extension)) {
      if (part === CELL_START) {
        if (cellDepth++ === 0) {
          started = false;
          space = false;
        } else if (started) space = true;
        continue;
      }
      if (part === CELL_END) {
        remaining -= pendingBreak?.length ?? 0;
        pendingBreak = undefined;
        cellDepth--;
        if (cellDepth > 0 && started) space = true;
        continue;
      }
      if (part === PARAGRAPH_START) {
        if (midLine) pendingBreak ??= "";
        continue;
      }
      let raw = part;
      if (pendingBreak !== undefined) {
        const next = pendingBreak + raw;
        const hasContent = /[^ \t]/u.test(raw);
        // Inline markup can split significant indentation across chunks.
        if (!hasContent && next.length < remaining) {
          pendingBreak = next;
          continue;
        }
        raw = hasContent && !/^[ \t]*\n/u.test(raw) ? "\n" + next : next;
        pendingBreak = undefined;
      }
      let value = raw.slice(0, remaining).replaceAll("\0", "");
      remaining -= Math.min(raw.length, remaining);
      if (cellDepth) {
        value = value.replaceAll(/\s+/g, " ");
        const trimmed = value.trim();
        if (trimmed) {
          const separator = started && (space || value.startsWith(" ")) ? " " : "";
          started = true;
          midLine = true;
          space = value.endsWith(" ");
          value = separator + trimmed;
        } else {
          space = value.endsWith(" ") || (!value && space);
          value = "";
        }
      } else {
        midLine = endsMidLine(value) ?? midLine;
      }
      result += value;
      if (remaining === 0) throw new Truncation("Output budget");
    }
  } catch (error) {
    if (!(error instanceof Truncation)) throw error;
    truncated = true;
  }
  result = result.replaceAll(/\n(?:[ \t]*\n){2,}/g, "\n\n").trim();
  if (!result && !truncated) throw new Error("No text extracted");
  return truncated ? result.replace(/[\uD800-\uDBFF]$/, "").trimEnd() + TRUNCATED : result;
}
