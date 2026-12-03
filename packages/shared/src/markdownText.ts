import { isLocalEditorFileUrl, LOCAL_FILE_LINK_SCHEMES } from "@hobotnica/contracts";

import { resolveCodexArtifactTemplate } from "./codexArtifactTemplates.ts";
import { codexFileCitationMarkdown, resolveCodexFileCitationLink } from "./codexFileCitations.ts";
import {
  absoluteFilePathMatches,
  isWindowsDrivePathHref,
  normalizeMarkdownLinkDestination,
  parseMarkdownSandboxFileLink,
  UNFINISHED_DRIVE_PATH,
} from "./markdownLinks.ts";
import { isWindowsAbsolutePath } from "./path.ts";
import { THREAD_LINK_PROTOCOL } from "./mcpIdentity.ts";

/**
 * A lean CommonMark + GFM reader for the server's chat-markdown consumers: thread find text, the
 * image sources a reply shows, and fenced code ranges. It builds a small HTML-shaped tree, as the
 * chat renderer's markdown -> HTML -> sanitize pipeline would, without a full HTML parser.
 */
export interface MarkdownNode {
  type: "root" | "element" | "text" | "raw";
  tagName?: string;
  properties?: Record<string, unknown>;
  value?: string;
  children?: MarkdownNode[];
}

export interface MarkdownTreeOptions {
  /** Every line ending renders as a line break (remark-breaks). */
  readonly breaks?: boolean;
  /** Parse raw HTML into elements and sanitize the tree, as assistant replies render. */
  readonly html?: boolean;
  /** Keep the whitespace typed at the start of each paragraph line, as user bubbles do. */
  readonly leadingWhitespace?: boolean;
  /** `~one~` strikes through; users type `~/path`, so their messages turn it off. */
  readonly singleTilde?: boolean;
  /** Render `★ Insight ───` callouts as quotes. */
  readonly insights?: boolean;
}

const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
const UNICODE_PUNCTUATION = /[\p{P}\p{S}]/u;
const UNICODE_WHITESPACE = /\s/u;

// HTML5 named references for ASCII, Latin-1, Latin Extended-A and general punctuation, plus
// the HTML 4 symbol, Greek, math and arrow names, as `name:hex` pairs. A Map, so `&constructor;`
// stays text.
const NAMED_ENTITIES = new Map(
  (
    "AElig:c6 AMP:26 Aacute:c1 Abreve:102 Acirc:c2 Agrave:c0 Alpha:391 Amacr:100 Aogon:104 " +
    "ApplyFunction:2061 Aring:c5 Atilde:c3 Auml:c4 Beta:392 COPY:a9 Cacute:106 Ccaron:10c " +
    "Ccedil:c7 Ccirc:108 Cdot:10a Cedilla:b8 CenterDot:b7 Chi:3a7 " +
    "CloseCurlyDoubleQuote:201d CloseCurlyQuote:2019 Dagger:2021 Dcaron:10e Delta:394 " +
    "DiacriticalAcute:b4 DiacriticalGrave:60 Dot:a8 DoubleDot:a8 Dstrok:110 ENG:14a ETH:d0 " +
    "Eacute:c9 Ecaron:11a Ecirc:ca Edot:116 Egrave:c8 Emacr:112 Eogon:118 Epsilon:395 " +
    "Eta:397 Euml:cb GT:3e Gamma:393 Gbreve:11e Gcedil:122 Gcirc:11c Gdot:120 Hat:5e " +
    "Hcirc:124 Hstrok:126 IJlig:132 Iacute:cd Icirc:ce Idot:130 Igrave:cc Imacr:12a " +
    "InvisibleComma:2063 InvisibleTimes:2062 Iogon:12e Iota:399 Itilde:128 Iuml:cf " +
    "Jcirc:134 Kappa:39a Kcedil:136 LT:3c Lacute:139 Lambda:39b Lcaron:13d Lcedil:13b " +
    "Lmidot:13f Lstrok:141 MediumSpace:205f Mu:39c Nacute:143 Ncaron:147 Ncedil:145 " +
    "NegativeMediumSpace:200b NegativeThickSpace:200b NegativeThinSpace:200b " +
    "NegativeVeryThinSpace:200b NewLine:a NoBreak:2060 NonBreakingSpace:a0 Ntilde:d1 Nu:39d " +
    "OElig:152 Oacute:d3 Ocirc:d4 Odblac:150 Ograve:d2 Omacr:14c Omega:3a9 Omicron:39f " +
    "OpenCurlyDoubleQuote:201c OpenCurlyQuote:2018 Oslash:d8 Otilde:d5 Ouml:d6 OverBar:203e " +
    "Phi:3a6 Pi:3a0 PlusMinus:b1 Prime:2033 Psi:3a8 QUOT:22 REG:ae Racute:154 Rcaron:158 " +
    "Rcedil:156 Rho:3a1 Sacute:15a Scaron:160 Scedil:15e Scirc:15c Sigma:3a3 THORN:de Tab:9 " +
    "Tau:3a4 Tcaron:164 Tcedil:162 Theta:398 ThinSpace:2009 Tstrok:166 Uacute:da Ubreve:16c " +
    "Ucirc:db Udblac:170 Ugrave:d9 Umacr:16a UnderBar:5f Uogon:172 Upsilon:3a5 Uring:16e " +
    "Utilde:168 Uuml:dc Verbar:2016 Vert:2016 VerticalLine:7c VeryThinSpace:200a Wcirc:174 " +
    "Xi:39e Yacute:dd Ycirc:176 Yuml:178 Zacute:179 Zcaron:17d Zdot:17b ZeroWidthSpace:200b " +
    "Zeta:396 aacute:e1 abreve:103 acirc:e2 acute:b4 aelig:e6 af:2061 agrave:e0 " +
    "alefsym:2135 alpha:3b1 amacr:101 amp:26 and:2227 ang:2220 angst:c5 aogon:105 apos:27 " +
    "aring:e5 ast:2a asymp:2248 atilde:e3 auml:e4 backprime:2035 bdquo:201e beta:3b2 " +
    "bprime:2035 brvbar:a6 bsemi:204f bsol:5c bull:2022 bullet:2022 cacute:107 cap:2229 " +
    "caret:2041 ccaron:10d ccedil:e7 ccirc:109 cdot:10b cedil:b8 cent:a2 centerdot:b7 " +
    "check:2713 chi:3c7 circ:2c6 circledR:ae clubs:2663 colon:3a comma:2c commat:40 " +
    "cong:2245 copy:a9 crarr:21b5 cup:222a curren:a4 dArr:21d3 dagger:2020 darr:2193 " +
    "dash:2010 dcaron:10f ddagger:2021 deg:b0 delta:3b4 diams:2666 die:a8 div:f7 divide:f7 " +
    "dollar:24 dstrok:111 eacute:e9 ecaron:11b ecirc:ea edot:117 egrave:e8 emacr:113 " +
    "empty:2205 emsp13:2004 emsp14:2005 emsp:2003 eng:14b ensp:2002 eogon:119 epsilon:3b5 " +
    "equals:3d equiv:2261 eta:3b7 eth:f0 euml:eb euro:20ac excl:21 exist:2203 fnof:192 " +
    "forall:2200 frac12:bd frac14:bc frac34:be frasl:2044 gamma:3b3 gbreve:11f gcirc:11d " +
    "gdot:121 ge:2265 grave:60 gt:3e hArr:21d4 hairsp:200a half:bd harr:2194 hcirc:125 " +
    "hearts:2665 hellip:2026 horbar:2015 hstrok:127 hybull:2043 hyphen:2010 iacute:ed " +
    "ic:2063 icirc:ee iexcl:a1 igrave:ec ijlig:133 imacr:12b image:2111 imath:131 " +
    "infin:221e inodot:131 int:222b iogon:12f iota:3b9 iquest:bf isin:2208 it:2062 " +
    "itilde:129 iuml:ef jcirc:135 kappa:3ba kcedil:137 kgreen:138 lArr:21d0 lacute:13a " +
    "lambda:3bb lang:27e8 laquo:ab larr:2190 lbrace:7b lbrack:5b lcaron:13e lcedil:13c " +
    "lceil:2308 lcub:7b ldquo:201c ldquor:201e le:2264 lfloor:230a lmidot:140 lowast:2217 " +
    "lowbar:5f loz:25ca lpar:28 lrm:200e lsaquo:2039 lsqb:5b lsquo:2018 lsquor:201a " +
    "lstrok:142 lt:3c macr:af mdash:2014 micro:b5 midast:2a middot:b7 minus:2212 mldr:2026 " +
    "mu:3bc nabla:2207 nacute:144 napos:149 nbsp:a0 ncaron:148 ncedil:146 ndash:2013 " +
    "ne:2260 ni:220b nldr:2025 not:ac notin:2209 nsub:2284 ntilde:f1 nu:3bd num:23 " +
    "numsp:2007 oacute:f3 ocirc:f4 odblac:151 oelig:153 ograve:f2 oline:203e omacr:14d " +
    "omega:3c9 omicron:3bf oplus:2295 or:2228 ordf:aa ordm:ba oslash:f8 otilde:f5 " +
    "otimes:2297 ouml:f6 para:b6 part:2202 percnt:25 period:2e permil:2030 perp:22a5 " +
    "pertenk:2031 phi:3c6 pi:3c0 piv:3d6 plus:2b plusmn:b1 pm:b1 pound:a3 prime:2032 " +
    "prod:220f prop:221d psi:3c8 puncsp:2008 qprime:2057 quest:3f quot:22 rArr:21d2 " +
    "racute:155 radic:221a rang:27e9 raquo:bb rarr:2192 rbrace:7d rbrack:5d rcaron:159 " +
    "rcedil:157 rceil:2309 rcub:7d rdquo:201d rdquor:201d real:211c reg:ae rfloor:230b " +
    "rho:3c1 rlm:200f rpar:29 rsaquo:203a rsqb:5d rsquo:2019 rsquor:2019 sacute:15b " +
    "sbquo:201a scaron:161 scedil:15f scirc:15d sdot:22c5 sect:a7 semi:3b shy:ad sigma:3c3 " +
    "sigmaf:3c2 sim:223c sol:2f spades:2660 star:2606 strns:af sub:2282 sube:2286 sum:2211 " +
    "sup1:b9 sup2:b2 sup3:b3 sup:2283 supe:2287 szlig:df tau:3c4 tcaron:165 tcedil:163 " +
    "there4:2234 theta:3b8 thetasym:3d1 thinsp:2009 thorn:fe tilde:2dc times:d7 tprime:2034 " +
    "trade:2122 tstrok:167 uArr:21d1 uacute:fa uarr:2191 ubreve:16d ucirc:fb udblac:171 " +
    "ugrave:f9 umacr:16b uml:a8 uogon:173 upsih:3d2 upsilon:3c5 uring:16f utilde:169 " +
    "uuml:fc verbar:7c vert:7c wcirc:175 weierp:2118 xi:3be yacute:fd ycirc:177 yen:a5 " +
    "yuml:ff zacute:17a zcaron:17e zdot:17c zeta:3b6 zwj:200d zwnj:200c"
  )
    .split(" ")
    .map((pair) => {
      const [name, hex] = pair.split(":");
      return [name!, String.fromCodePoint(parseInt(hex!, 16))] as const;
    }),
);

const ENTITY = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/y;

/** The character an entity at `index` names, and its length, or undefined. */
function readEntity(text: string, index: number): [string, number] | undefined {
  ENTITY.lastIndex = index;
  const match = ENTITY.exec(text);
  if (!match) return undefined;
  if (match[3] !== undefined) {
    const named = NAMED_ENTITIES.get(match[3]);
    return named === undefined ? undefined : [named, match[0].length];
  }
  const code = parseInt(match[1] ?? match[2]!, match[1] === undefined ? 10 : 16);
  const valid = code !== 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return [valid ? String.fromCodePoint(code) : "�", match[0].length];
}

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const entity = text[index] === "&" ? readEntity(text, index) : undefined;
    if (entity) {
      out += entity[0];
      index += entity[1] - 1;
    } else out += text[index];
  }
  return out;
}

/** Backslash escapes and entities, as in link destinations, titles, and fence info. */
function unescapeString(text: string): string {
  if (!text.includes("\\") && !text.includes("&")) return text;
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (character === "\\" && ASCII_PUNCTUATION.test(text[index + 1] ?? "")) {
      out += text[++index];
      continue;
    }
    const entity = character === "&" ? readEntity(text, index) : undefined;
    if (entity) {
      out += entity[0];
      index += entity[1] - 1;
    } else out += character;
  }
  return out;
}

/** micromark's normalizeUri: percent-encode what a URL cannot hold, keeping valid escapes. */
function normalizeUri(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 37 && /^[A-Za-z0-9]{2}/.test(value.slice(index + 1, index + 3))) {
      out += value.slice(index, index + 3);
      index += 2;
    } else if (code < 128) {
      const character = value[index]!;
      out += /[!#$&-;=?-Z_a-z~]/.test(character) ? character : encodeURIComponent(character);
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += encodeURIComponent(value.slice(index, index + 2));
        index += 1;
      } else out += "%EF%BF%BD";
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "%EF%BF%BD";
    } else out += encodeURIComponent(value[index]!);
  }
  return out;
}

const normalizeLabel = (label: string) =>
  label
    .trim()
    .replace(/[\t\n\r ]+/g, " ")
    .toLowerCase()
    .toUpperCase();

const DIRECTIVE_NAME_END = /^(?:$|[\s\p{P}\p{S}])/u;
const DIRECTIVE_ATTRIBUTE =
  /\s*(?:([#.])([^\s"'<=>`{}#.]+)|([A-Za-z_:][\w.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<=>`{}]+)))?)\s*/y;

interface Directive {
  readonly end: number;
  readonly label?: string;
  readonly attributes: Record<string, string | null>;
}

/** `[label]{attributes}` after a directive name at `index`, or undefined when malformed. */
function readDirectiveTail(text: string, index: number, labelAllowed: boolean) {
  let label: string | undefined;
  let cursor = index;
  if (text[cursor] === "[" && labelAllowed) {
    let depth = 0;
    for (; cursor < text.length; cursor++) {
      if (text[cursor] === "\\") cursor++;
      else if (text[cursor] === "[") depth++;
      else if (text[cursor] === "]" && --depth === 0) break;
    }
    if (cursor >= text.length) return undefined;
    label = text.slice(index + 1, cursor);
    cursor += 1;
  }
  const attributes: Record<string, string | null> = {};
  if (text[cursor] === "{") {
    cursor += 1;
    while (text[cursor] !== "}") {
      DIRECTIVE_ATTRIBUTE.lastIndex = cursor;
      const match = DIRECTIVE_ATTRIBUTE.exec(text);
      if (!match || match[0].length === 0) return undefined;
      cursor = DIRECTIVE_ATTRIBUTE.lastIndex;
      if (match[1] === "#") attributes.id = decodeEntities(match[2]!);
      else if (match[1] === ".") {
        attributes.class = [attributes.class, decodeEntities(match[2]!)].filter(Boolean).join(" ");
      } else {
        const value = match[4] ?? match[5] ?? match[6];
        attributes[match[3]!] = value === undefined ? null : decodeEntities(value);
      }
    }
    cursor += 1;
  }
  const directive: Directive = {
    end: cursor,
    attributes,
    ...(label === undefined ? {} : { label }),
  };
  return directive;
}

function readDirective(text: string, index: number, name: string, labelAllowed = true) {
  if (!text.startsWith(name, index)) return undefined;
  const after = index + name.length;
  if (!DIRECTIVE_NAME_END.test(text.slice(after, after + 1)) || text[after] === "-")
    return undefined;
  if (text[after] === "_") return undefined;
  return readDirectiveTail(text, after, labelAllowed);
}

const FILE_CITATION = ":codex-file-citation";
const FOLLOW_UP = ":codex-followup";
const ARTIFACT_TEMPLATE = /^ {0,3}::artifact-template(?=$|[\s[{])/;

interface Line {
  readonly text: string;
  readonly offset: number;
  readonly eol: string;
}

/** A position inside a line: `column` is where `text[index]` starts, `partial` is the part of a tab already used. */
interface Cursor {
  readonly line: Line;
  index: number;
  column: number;
  partial: number;
}

const tabWidth = (column: number) => 4 - (column % 4);

function indentOf(cursor: Cursor): number {
  let columns = 0;
  let column = cursor.column;
  for (let index = cursor.index; index < cursor.line.text.length; index++) {
    const character = cursor.line.text[index];
    if (character !== " " && character !== "\t") break;
    const width = character === "\t" ? tabWidth(column) : 1;
    columns += index === cursor.index ? width - cursor.partial : width;
    column += width;
  }
  return columns;
}

function skipColumns(cursor: Cursor, count: number): void {
  let left = count;
  while (left > 0) {
    const character = cursor.line.text[cursor.index];
    if (character !== " " && character !== "\t") return;
    const width = character === "\t" ? tabWidth(cursor.column) : 1;
    const remaining = width - cursor.partial;
    if (remaining > left) {
      cursor.partial += left;
      return;
    }
    left -= remaining;
    cursor.index += 1;
    cursor.column += width;
    cursor.partial = 0;
  }
}

function restOf(cursor: Cursor): string {
  const text = cursor.line.text;
  if (cursor.partial === 0) return text.slice(cursor.index);
  return " ".repeat(tabWidth(cursor.column) - cursor.partial) + text.slice(cursor.index + 1);
}

function advance(cursor: Cursor, count: number): void {
  cursor.index += count;
  cursor.column += count;
  cursor.partial = 0;
}

type Block =
  | {
      kind: "quote";
      children: Block[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | {
      kind: "list";
      ordered: boolean;
      marker: string;
      first: number;
      start: number;
      children: Block[];
      tight: boolean;
      startLine: number;
      endLine: number;
      end: number;
      /** A non-item block followed it, so a same-marker item starts a new list. */
      endedBefore?: boolean;
    }
  | {
      kind: "item";
      children: Block[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
      contentIndent: number;
      marker: string;
      number: number;
    }
  | {
      kind: "footnote";
      label: string;
      children: Block[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
      contentIndent: number;
    }
  | {
      kind: "paragraph";
      lines: string[];
      leads: string[];
      eols: string[];
      start: number;
      end: number;
      startLine: number;
      endLine: number;
      heading?: number;
    }
  | {
      kind: "code";
      lines: string[];
      eols: string[];
      fence?: string;
      fenceIndent: number;
      info: string;
      closed: boolean;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | {
      kind: "html";
      lines: string[];
      eols: string[];
      end: number;
      endCondition: RegExp | null;
      start: number;
      startLine: number;
      endLine: number;
      closed: boolean;
    }
  | {
      kind: "heading";
      level: number;
      text: string;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | { kind: "hr"; start: number; end: number; startLine: number; endLine: number }
  | {
      kind: "table";
      rows: string[][];
      aligns: number;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    }
  | {
      kind: "directive";
      attributes: Record<string, string | null>;
      source: string;
      start: number;
      end: number;
      startLine: number;
      endLine: number;
    };

type Container =
  | Extract<Block, { kind: "quote" | "item" | "list" | "footnote" }>
  | { kind: "root"; children: Block[] };

const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const HTML_BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const TAG_NAME = "[A-Za-z][A-Za-z0-9-]*";
const ATTRIBUTE = `(?:[ \\t\\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \\t\\n]*=[ \\t\\n]*(?:[^"'=<>\`/\\x00-\\x20]+|'[^']*'|"[^"]*"))?)`;
const OPEN_TAG = `<${TAG_NAME}${ATTRIBUTE}*[ \\t\\n]*/?>`;
const CLOSE_TAG = `</${TAG_NAME}[ \\t\\n]*>`;
const INLINE_HTML = new RegExp(
  `${OPEN_TAG}|${CLOSE_TAG}|<!---?>|<!--[\\s\\S]*?-->|<\\?[\\s\\S]*?\\?>|<![A-Za-z][^>]*>|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>`,
  "y",
);
const HTML_BLOCK_STARTS: ReadonlyArray<[RegExp, RegExp | null, boolean]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i, true],
  [/^ {0,3}<!--/, /-->/, true],
  [/^ {0,3}<\?/, /\?>/, true],
  [/^ {0,3}<![A-Za-z]/, />/, true],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/, true],
  [new RegExp(`^ {0,3}</?(?:${HTML_BLOCK_TAGS})(?:\\s|/?>|$)`, "i"), null, true],
  [new RegExp(`^ {0,3}(?:${OPEN_TAG}|${CLOSE_TAG})[ \\t]*$`), null, false],
];

function htmlBlockStart(text: string, interruptsParagraph: boolean) {
  for (const [start, end, interrupts] of HTML_BLOCK_STARTS) {
    if ((interrupts || !interruptsParagraph) && start.test(text)) return { end };
  }
  return undefined;
}

function splitLines(source: string): Line[] {
  const lines: Line[] = [];
  const pattern = /\r\n|\r|\n/g;
  let offset = 0;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    lines.push({ text: source.slice(offset, match.index), offset, eol: match[0] });
    offset = match.index + match[0].length;
  }
  lines.push({ text: source.slice(offset), offset, eol: "" });
  return lines;
}

function tableCells(row: string): string[] {
  let text = row.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\\" && text[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (text[index] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += text[index];
  }
  cells.push(cell.trim());
  return cells;
}

/** Parses the block structure of `source`, CommonMark style, with GFM tables. */
function parseMarkdownBlocks(source: string): Block[] {
  const lines = splitLines(source);
  const root: Container = { kind: "root", children: [] };
  const open: Array<Extract<Container, { kind: "quote" | "item" | "footnote" }>> = [];
  let tip: Extract<Block, { kind: "paragraph" | "code" | "html" | "table" }> | undefined;
  let tipParent: Container = root;
  const lastLine = lines.length - 1;

  const innermost = (): Container => open.at(-1) ?? root;
  const closeTip = () => {
    if (tip?.kind === "code" && !tip.fence) {
      while (tip.lines.length > 0 && tip.lines.at(-1)!.trim() === "") {
        tip.lines.pop();
        tip.eols.pop();
      }
    }
    if (tip?.kind === "paragraph") finishParagraph(tip, tipParent);
    tip = undefined;
  };
  const closeContainers = (depth: number, lineIndex: number) => {
    if (open.length > depth) closeTip();
    while (open.length > depth) {
      const container = open.pop()!;
      container.endLine = Math.max(container.endLine, lineIndex - 1);
    }
  };
  const add = (block: Block) => {
    const parent = innermost();
    if (block.kind === "item") {
      const list = parent.children.at(-1);
      const marker = block.marker;
      if (list?.kind === "list" && list.marker === marker && !list.endedBefore) {
        list.children.push(block);
      } else {
        const ordered = /\d/.test(marker);
        parent.children.push({
          kind: "list",
          ordered,
          marker,
          first: block.number,
          start: block.start,
          children: [block],
          tight: true,
          startLine: block.startLine,
          endLine: block.endLine,
          end: block.end,
        });
      }
      return;
    }
    const last = parent.children.at(-1);
    if (last?.kind === "list") last.endedBefore = true;
    parent.children.push(block);
  };
  const lineEnd = (index: number) => lines[index]!.offset + lines[index]!.text.length;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    if (lineIndex === lastLine && line.text === "" && lineIndex > 0) break;
    const cursor: Cursor = { line, index: 0, column: 0, partial: 0 };
    let matched = 0;
    for (const container of open) {
      if (container.kind === "quote") {
        const indent = indentOf(cursor);
        if (indent <= 3 && restOf(cursor).trimStart().startsWith(">")) {
          skipColumns(cursor, indent);
          advance(cursor, 1);
          if (line.text[cursor.index] === " " || line.text[cursor.index] === "\t")
            skipColumns(cursor, 1);
        } else break;
      } else {
        const blank = restOf(cursor).trim() === "";
        if (blank) {
          if (container.children.length === 0 && container.startLine < lineIndex) break;
          skipColumns(cursor, Math.min(indentOf(cursor), container.contentIndent));
        } else if (indentOf(cursor) >= container.contentIndent) {
          skipColumns(cursor, container.contentIndent);
        } else break;
      }
      matched += 1;
    }

    if ((tip?.kind === "code" && tip.fence) || tip?.kind === "html") {
      if (matched === open.length) {
        const rest = restOf(cursor);
        if (tip.kind === "code") {
          const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rest);
          if (close && close[1]![0] === tip.fence![0] && close[1]!.length >= tip.fence!.length) {
            tip.closed = true;
            tip.end = lineEnd(lineIndex);
            tip.endLine = lineIndex;
            tip = undefined;
            continue;
          }
          const strip = Math.min(indentOf(cursor), tip.fenceIndent);
          skipColumns(cursor, strip);
          tip.lines.push(restOf(cursor));
          tip.eols.push(line.eol);
          tip.end = lineEnd(lineIndex);
          tip.endLine = lineIndex;
          continue;
        }
        if (tip.endCondition || rest.trim() !== "") {
          tip.lines.push(rest);
          tip.eols.push(line.eol);
          tip.end = lineEnd(lineIndex);
          tip.endLine = lineIndex;
          if (tip.endCondition?.test(rest)) {
            tip.closed = true;
            tip = undefined;
          }
          continue;
        }
        tip = undefined;
      } else {
        closeContainers(matched, lineIndex);
      }
    }

    // New containers.
    let rest = restOf(cursor);
    let lazy = tip?.kind === "paragraph" && matched < open.length;
    for (;;) {
      const indent = indentOf(cursor);
      if (indent >= 4) break;
      const content = rest.slice(indent);
      const footnote = /^\[\^([^\]\s]+)\]:/.exec(content);
      if (footnote) {
        closeContainers(matched, lineIndex);
        if (tip) closeTip();
        skipColumns(cursor, indent);
        advance(cursor, footnote[0].length);
        skipColumns(cursor, indentOf(cursor));
        const definition: Extract<Block, { kind: "footnote" }> = {
          kind: "footnote",
          label: normalizeLabel(footnote[1]!),
          children: [],
          start: line.offset + cursor.index,
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
          contentIndent: 4,
        };
        add(definition);
        open.push(definition);
        matched = open.length;
        lazy = false;
        rest = restOf(cursor);
        continue;
      }
      if (content.startsWith(">")) {
        closeContainers(matched, lineIndex);
        if (tip) closeTip();
        skipColumns(cursor, indent);
        advance(cursor, 1);
        if (line.text[cursor.index] === " " || line.text[cursor.index] === "\t")
          skipColumns(cursor, 1);
        const quote: Extract<Block, { kind: "quote" }> = {
          kind: "quote",
          children: [],
          start: line.offset + cursor.index - 1,
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
        };
        add(quote);
        open.push(quote);
        matched = open.length;
        lazy = false;
        rest = restOf(cursor);
        continue;
      }
      const marker = /^(?:([-+*])|(\d{1,9})([.)]))(?=[ \t]|$)/.exec(content);
      if (!marker || THEMATIC_BREAK.test(rest)) break;
      const afterMarker = content.slice(marker[0].length);
      const blankItem = afterMarker.trim() === "";
      const interrupting = tip?.kind === "paragraph" && matched === open.length;
      if (interrupting && (blankItem || (marker[2] !== undefined && marker[2] !== "1"))) break;
      closeContainers(matched, lineIndex);
      if (tip) closeTip();
      skipColumns(cursor, indent);
      const markerStart = line.offset + cursor.index;
      advance(cursor, marker[0].length);
      const spaces = indentOf(cursor);
      let contentIndent: number;
      if (blankItem) contentIndent = marker[0].length + 1;
      else if (spaces >= 5) {
        contentIndent = marker[0].length + 1;
        skipColumns(cursor, 1);
      } else {
        contentIndent = marker[0].length + spaces;
        skipColumns(cursor, spaces);
      }
      const item = {
        kind: "item",
        children: [],
        start: markerStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
        contentIndent: indent + contentIndent,
        marker: marker[1] ?? marker[3]!,
        number: marker[2] === undefined ? 1 : Number(marker[2]),
      } satisfies Block;
      add(item);
      open.push(item);
      matched = open.length;
      lazy = false;
      rest = restOf(cursor);
    }

    const indent = indentOf(cursor);
    const trimmed = rest.trim();
    if (lazy) {
      const continuation =
        trimmed !== "" &&
        (indent >= 4 ||
          (!THEMATIC_BREAK.test(rest) &&
            !ATX_HEADING.test(rest) &&
            !FENCE_OPEN.test(rest) &&
            !htmlBlockStart(rest, true)));
      // micromark starts an HTML block that cannot interrupt a paragraph inside the lazy containers.
      if (continuation && indent < 4 && tip?.kind === "paragraph" && htmlBlockStart(rest, false)) {
        closeTip();
        const block: Extract<Block, { kind: "html" }> = {
          kind: "html",
          lines: [rest],
          eols: [line.eol],
          endCondition: null,
          closed: false,
          start: line.offset + cursor.index + (rest.length - rest.trimStart().length),
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
        };
        add(block);
        tip = block;
        tipParent = innermost();
        continue;
      }
      if (continuation && tip?.kind === "paragraph") {
        tip.lines.push(rest.trimStart());
        tip.leads.push("");
        tip.eols.push(line.eol);
        tip.end = lineEnd(lineIndex);
        tip.endLine = lineIndex;
        for (const container of open) container.endLine = lineIndex;
        continue;
      }
    }
    closeContainers(matched, lineIndex);
    for (const container of open) {
      container.endLine = lineIndex;
      container.end = lineEnd(lineIndex);
    }

    const parent = innermost();
    if (trimmed === "") {
      if (tip?.kind === "code") {
        skipColumns(cursor, Math.min(4, indent));
        tip.lines.push(restOf(cursor));
        tip.eols.push(line.eol);
      } else if (tip) closeTip();
      continue;
    }
    if (tip?.kind === "code" && indent >= 4) {
      skipColumns(cursor, 4);
      tip.lines.push(restOf(cursor));
      tip.eols.push(line.eol);
      tip.end = lineEnd(lineIndex);
      tip.endLine = lineIndex;
      continue;
    }
    if (tip?.kind === "table") {
      if (
        indent < 4 &&
        !THEMATIC_BREAK.test(rest) &&
        !ATX_HEADING.test(rest) &&
        !FENCE_OPEN.test(rest) &&
        !htmlBlockStart(rest, false)
      ) {
        tip.rows.push(tableCells(rest));
        tip.end = lineEnd(lineIndex);
        tip.endLine = lineIndex;
        continue;
      }
      closeTip();
    }
    const paragraph = tip?.kind === "paragraph" ? tip : undefined;
    const blockStart =
      line.offset + cursor.index + (indent < 4 ? rest.length - rest.trimStart().length : 0);
    if (paragraph) {
      const setext = SETEXT.exec(rest);
      if (setext && indent < 4) {
        finishParagraph(paragraph, tipParent);
        tip = undefined;
        if (paragraph.lines.length > 0) {
          paragraph.heading = setext[1]![0] === "=" ? 1 : 2;
          paragraph.end = lineEnd(lineIndex);
          paragraph.endLine = lineIndex;
          continue;
        }
      } else if (
        indent < 4 &&
        TABLE_DELIMITER.test(rest) &&
        rest.includes("-") &&
        tableCells(rest).length === tableCells(paragraph.lines.at(-1)!).length
      ) {
        const header = paragraph.lines.pop()!;
        paragraph.leads.pop();
        paragraph.eols.pop();
        const headerLine = paragraph.endLine;
        paragraph.endLine -= 1;
        if (paragraph.lines.length > 0) {
          paragraph.eols[paragraph.eols.length - 1] = "";
          finishParagraph(paragraph, parent);
        } else parent.children.pop();
        const table: Extract<Block, { kind: "table" }> = {
          kind: "table",
          rows: [tableCells(header)],
          aligns: tableCells(rest).length,
          start: lines[headerLine]!.offset,
          end: lineEnd(lineIndex),
          startLine: headerLine,
          endLine: lineIndex,
        };
        parent.children.push(table);
        tip = table;
        tipParent = parent;
        continue;
      }
    }
    if (indent >= 4 && !paragraph) {
      skipColumns(cursor, 4);
      const code: Extract<Block, { kind: "code" }> = {
        kind: "code",
        lines: [restOf(cursor)],
        eols: [line.eol],
        fenceIndent: 0,
        info: "",
        closed: true,
        start: line.offset + cursor.index,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      };
      add(code);
      tip = code;
      tipParent = parent;
      continue;
    }
    const fence = indent < 4 ? FENCE_OPEN.exec(rest) : null;
    if (fence && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) {
      if (tip) closeTip();
      const code: Extract<Block, { kind: "code" }> = {
        kind: "code",
        lines: [],
        eols: [],
        fence: fence[2]!,
        fenceIndent: fence[1]!.length,
        info: unescapeString(fence[3]!.trim()),
        closed: false,
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      };
      add(code);
      tip = code;
      tipParent = parent;
      continue;
    }
    const heading = indent < 4 ? ATX_HEADING.exec(rest) : null;
    if (heading) {
      if (tip) closeTip();
      let text = heading[2] ?? "";
      if (/^#+$/.test(text)) text = "";
      add({
        kind: "heading",
        level: heading[1]!.length,
        text,
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      });
      continue;
    }
    if (indent < 4 && THEMATIC_BREAK.test(rest)) {
      if (tip) closeTip();
      add({
        kind: "hr",
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      });
      continue;
    }
    const html = indent < 4 ? htmlBlockStart(rest, paragraph !== undefined) : undefined;
    if (html) {
      if (tip) closeTip();
      const block: Extract<Block, { kind: "html" }> = {
        kind: "html",
        lines: [rest],
        eols: [line.eol],
        endCondition: html.end,
        closed: false,
        start: blockStart,
        end: lineEnd(lineIndex),
        startLine: lineIndex,
        endLine: lineIndex,
      };
      add(block);
      if (html.end?.test(rest.slice(4))) block.closed = true;
      else {
        tip = block;
        tipParent = parent;
      }
      continue;
    }
    if (indent < 4 && ARTIFACT_TEMPLATE.test(rest)) {
      const directive = readDirectiveTail(rest.trim(), "::artifact-template".length, true);
      if (directive && rest.trim().slice(directive.end).trim() === "") {
        if (tip) closeTip();
        add({
          kind: "directive",
          attributes: directive.attributes,
          source: rest.trim(),
          start: blockStart,
          end: lineEnd(lineIndex),
          startLine: lineIndex,
          endLine: lineIndex,
        });
        continue;
      }
    }
    if (paragraph) {
      paragraph.lines.push(rest.trimStart());
      paragraph.leads.push(rest.slice(0, rest.length - rest.trimStart().length));
      paragraph.eols.push(line.eol);
      paragraph.end = lineEnd(lineIndex);
      paragraph.endLine = lineIndex;
      continue;
    }
    if (tip) closeTip();
    const block: Extract<Block, { kind: "paragraph" }> = {
      kind: "paragraph",
      lines: [rest.trimStart()],
      leads: [rest.slice(0, rest.length - rest.trimStart().length)],
      eols: [line.eol],
      start: blockStart,
      end: lineEnd(lineIndex),
      startLine: lineIndex,
      endLine: lineIndex,
    };
    add(block);
    tip = block;
    tipParent = parent;
  }
  closeContainers(0, lines.length);
  closeTip();
  settleLists(root.children);
  return root.children;
}

interface Definitions {
  readonly links: Map<string, { url: string; title?: string }>;
  readonly footnotes: Map<string, Block[]>;
  readonly footnoteOrder: string[];
  readonly footnoteCounts: Map<string, number>;
}

const emptyDefinitions = (): Definitions => ({
  links: new Map(),
  footnotes: new Map(),
  footnoteOrder: [],
  footnoteCounts: new Map(),
});
// Reference definitions apply document-wide, so parsing collects them for the inline pass.
let definitions = emptyDefinitions();

const LINK_DEFINITION =
  /^\[((?:[^\\[\]]|\\.){1,999})\]:[ \t]*\n?[ \t]*(<(?:[^\\<>\n]|\\.)*>|[^\s<]\S*)(?:[ \t]*\n?[ \t]*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*(?:\n|$)/;

/** Takes link reference definitions off the paragraph's start; drops it if nothing remains. */
function finishParagraph(paragraph: Extract<Block, { kind: "paragraph" }>, parent: Container) {
  if (!paragraph.lines[0]?.startsWith("[")) return;
  let consumedLines = 0;
  let text = paragraph.lines.join("\n");
  while (text !== "") {
    const definition = LINK_DEFINITION.exec(text);
    if (!definition || definition[1]!.trim() === "") break;
    const label = normalizeLabel(definition[1]!);
    const destination = definition[2]!.startsWith("<")
      ? definition[2]!.slice(1, -1)
      : definition[2]!;
    const url = isWindowsAbsolutePath(destination)
      ? decodeEntities(destination)
      : unescapeString(destination);
    if (!definitions.links.has(label)) {
      const title =
        definition[3] === undefined ? undefined : unescapeString(definition[3].slice(1, -1));
      definitions.links.set(label, { url, ...(title === undefined ? {} : { title }) });
    }
    consumedLines +=
      (definition[0].match(/\n/g) ?? []).length + (definition[0].endsWith("\n") ? 0 : 1);
    text = text.slice(definition[0].length);
  }
  if (consumedLines === 0) return;
  paragraph.lines.splice(0, consumedLines);
  paragraph.leads.splice(0, consumedLines);
  paragraph.eols.splice(0, consumedLines);
  if (paragraph.lines.length === 0) {
    const index = parent.children.lastIndexOf(paragraph);
    if (index >= 0) parent.children.splice(index, 1);
  }
}

/** The last line holding content, past any blank lines a container took. */
function contentEnd(block: Block): number {
  if (block.kind !== "list" && block.kind !== "item" && block.kind !== "quote")
    return block.endLine;
  const last = block.children.at(-1);
  return last === undefined ? block.startLine : Math.max(block.startLine, contentEnd(last));
}

/** A list is loose when a blank line separates its items or two blocks inside one. */
function settleLists(blocks: Block[]) {
  for (const block of blocks) {
    if (block.kind === "list") {
      const items = block.children as Array<Extract<Block, { kind: "item" }>>;
      block.end = items.at(-1)?.end ?? block.end;
      block.endLine = contentEnd(block);
      block.tight = items.every((item, index) => {
        const next = items[index + 1];
        if (next && next.startLine > contentEnd(item) + 1) return false;
        return item.children.every((child, childIndex) => {
          const following = item.children[childIndex + 1];
          return !following || following.startLine <= contentEnd(child) + 1;
        });
      });
      for (const item of items) settleLists(item.children);
    } else if (block.kind === "quote" || block.kind === "footnote") settleLists(block.children);
  }
}

interface InlineOptions {
  readonly singleTilde: boolean;
  readonly breaks: boolean;
  readonly leads?: readonly string[];
}

interface Delimiter {
  readonly node: MarkdownNode;
  readonly character: string;
  readonly length: number;
  remaining: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
}

interface Bracket {
  readonly index: number;
  readonly image: boolean;
  readonly delimiters: number;
  readonly position: number;
  active: boolean;
}

const text = (value: string): MarkdownNode => ({ type: "text", value });
const element = (
  tagName: string,
  properties: Record<string, unknown> = {},
  children: MarkdownNode[] = [],
): MarkdownNode => ({ type: "element", tagName, properties, children });

function flanking(before: string, after: string) {
  const afterSpace = after === "" || UNICODE_WHITESPACE.test(after);
  const beforeSpace = before === "" || UNICODE_WHITESPACE.test(before);
  const afterPunctuation = UNICODE_PUNCTUATION.test(after);
  const beforePunctuation = UNICODE_PUNCTUATION.test(before);
  const left = !afterSpace && (!afterPunctuation || beforeSpace || beforePunctuation);
  const right = !beforeSpace && (!beforePunctuation || afterSpace || afterPunctuation);
  return { left, right, beforePunctuation, afterPunctuation };
}

/**
 * CommonMark's delimiter run matching. `below` links each delimiter to the nearest one under it
 * that may still open, a match unlinks the run between the pair, and `openersBottom` keeps a
 * failed scan from being repeated, so a paragraph's matching stays linear.
 */
function processEmphasis(delimiters: Delimiter[], bottom: number) {
  const below: number[] = [];
  for (let index = bottom; index < delimiters.length; index++) below.push(index - 1);
  const previous = (index: number) => below[index - bottom]!;
  const openersBottom = new Map<string, number>();
  for (let closerIndex = bottom; closerIndex < delimiters.length; closerIndex++) {
    const closer = delimiters[closerIndex]!;
    if (!closer.canClose || closer.remaining === 0) continue;
    const key =
      closer.character === "~"
        ? `~${closer.length}`
        : `${closer.character}${closer.length % 3}${closer.canOpen ? "o" : ""}`;
    const floor = openersBottom.get(key) ?? bottom - 1;
    let above = closerIndex;
    let openerIndex = previous(closerIndex);
    for (; openerIndex > floor; openerIndex = previous(openerIndex)) {
      const opener = delimiters[openerIndex]!;
      if (!opener.canOpen || opener.remaining === 0) {
        below[above - bottom] = previous(openerIndex);
        continue;
      }
      above = openerIndex;
      if (opener.character !== closer.character) continue;
      if (closer.character === "~") {
        if (opener.remaining === closer.remaining) break;
      } else if (
        !(
          (opener.canClose || closer.canOpen) &&
          (opener.length + closer.length) % 3 === 0 &&
          !(opener.length % 3 === 0 && closer.length % 3 === 0)
        )
      ) {
        break;
      }
    }
    if (openerIndex <= floor) {
      openersBottom.set(key, closerIndex - 1);
      continue;
    }
    const opener = delimiters[openerIndex]!;
    const used =
      closer.character === "~"
        ? closer.remaining
        : opener.remaining >= 2 && closer.remaining >= 2
          ? 2
          : 1;
    opener.remaining -= used;
    closer.remaining -= used;
    below[closerIndex - bottom] = opener.remaining > 0 ? openerIndex : previous(openerIndex);
    if (closer.remaining > 0) closerIndex -= 1;
  }
  for (let index = bottom; index < delimiters.length; index++) {
    const delimiter = delimiters[index]!;
    delimiter.node.value = delimiter.character.repeat(delimiter.remaining);
  }
  delimiters.length = bottom;
}

/** A link destination and optional title starting at `index` (just past `(`), or undefined. */
function readResource(source: string, index: number) {
  let cursor = index;
  const skipSpace = () => {
    const match = /^[ \t]*(?:\n[ \t]*)?/.exec(source.slice(cursor))!;
    cursor += match[0].length;
  };
  skipSpace();
  let raw = "";
  if (source[cursor] === "<") {
    const end = /^<((?:[^\\<>\n]|\\.)*)>/.exec(source.slice(cursor));
    if (!end) return undefined;
    raw = end[1]!;
    cursor += end[0].length;
  } else {
    let depth = 0;
    const start = cursor;
    for (; cursor < source.length; cursor++) {
      const character = source[cursor]!;
      if (character === "\\" && ASCII_PUNCTUATION.test(source[cursor + 1] ?? "")) cursor++;
      else if (character === "(") depth++;
      else if (character === ")") {
        if (depth === 0) break;
        depth--;
      } else if (/[\s\x00-\x1f]/.test(character)) break;
    }
    if (depth !== 0) return undefined;
    raw = source.slice(start, cursor);
  }
  const beforeTitle = cursor;
  skipSpace();
  let title: string | undefined;
  if (cursor > beforeTitle || source[cursor] === ")") {
    const titleMatch = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\))/.exec(
      source.slice(cursor),
    );
    if (titleMatch && cursor > beforeTitle) {
      title = unescapeString(titleMatch[1] ?? titleMatch[2] ?? titleMatch[3] ?? "");
      cursor += titleMatch[0].length;
      skipSpace();
    }
  }
  if (source[cursor] !== ")") return undefined;
  const url = isWindowsAbsolutePath(raw) ? decodeEntities(raw) : unescapeString(raw);
  return { url, title, end: cursor + 1 };
}

function readLabel(source: string, index: number) {
  const match = /^\[((?:[^\\[\]]|\\.){0,999})\]/.exec(source.slice(index));
  return match ? { label: match[1]!, end: index + match[0].length } : undefined;
}

function textContent(nodes: readonly MarkdownNode[]): string {
  return nodes.map((node) => node.value ?? textContent(node.children ?? [])).join("");
}

// Punctuation from CJK Symbols and Punctuation, Halfwidth and Fullwidth Forms, and Arabic script.
const SCRIPT_PUNCTUATION = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;
const DOMAIN = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/u;

/** GFM's bare `http(s)://` and `www.` links, which run to whitespace less trailing punctuation. */
function readAutolinkLiteral(source: string, index: number, inBrackets: boolean) {
  const scheme = /^(?:https?:\/\/|www\.)/i.exec(source.slice(index))?.[0];
  if (!scheme) return undefined;
  const rest = source.slice(index + scheme.length);
  const domain = DOMAIN.exec(rest)?.[0];
  if (!domain) return undefined;
  const labels = domain.split(".");
  if (labels.slice(-2).some((label) => label.includes("_"))) return undefined;
  if (/^www\./i.test(scheme) && labels.length < 1) return undefined;
  let label = scheme + (inBrackets ? /^[^\s<\]]*/ : /^[^\s<]*/).exec(rest)![0];
  const punctuation = label.search(/[^!-~]/u);
  if (punctuation > 0 && SCRIPT_PUNCTUATION.test(label.charAt(punctuation))) {
    label = label.slice(0, punctuation);
  }
  // One backward pass: trailing punctuation, a trailing entity, or an unbalanced `)` each end it.
  let open = 0;
  let close = 0;
  for (const character of label) {
    if (character === "(") open++;
    else if (character === ")") close++;
  }
  let end = label.length;
  for (;;) {
    const last = label[end - 1];
    if (last !== undefined && "?!.,:*_~".includes(last)) end--;
    else if (last === ")" && close > open) {
      end--;
      close--;
    } else if (last === ";") {
      let start = end - 1;
      while (start > 0 && /[A-Za-z0-9]/.test(label[start - 1]!)) start--;
      if (start === end - 1 || label[start - 1] !== "&") break;
      end = start - 1;
    } else break;
  }
  label = label.slice(0, end);
  if (label.length <= scheme.length) return undefined;
  return { label, href: /^www\./i.test(label) ? `http://${label}` : label };
}

/** Parses inline markdown into nodes; line endings stay in text unless `breaks` is set. */
function parseInline(source: string, options: InlineOptions): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  const delimiters: Delimiter[] = [];
  const brackets: Bracket[] = [];
  let buffer = "";
  let line = 0;
  const flush = () => {
    if (buffer) nodes.push(text(buffer));
    buffer = "";
  };
  const lineBreak = (hard: boolean, ending: string) => {
    buffer = buffer.replace(/[ \t]+$/, "");
    line += 1;
    if (hard || options.breaks) {
      flush();
      nodes.push(element("br"));
    } else buffer += ending;
    const lead = options.leads?.[line];
    if (lead) nodes.push({ type: "text", value: "", properties: { lead } });
  };

  let index = 0;
  while (index < source.length) {
    const character = source[index]!;
    if (character === "\\") {
      const next = source[index + 1];
      if (next === "\n" || next === "\r") {
        const ending = source.startsWith("\r\n", index + 1) ? "\r\n" : next;
        index += 1 + ending.length;
        lineBreak(true, ending);
        continue;
      }
      if (next !== undefined && ASCII_PUNCTUATION.test(next)) {
        const word = buffer.slice(buffer.search(/\S*$/));
        buffer += UNFINISHED_DRIVE_PATH.test(word) ? `\\${next}` : next;
        index += 2;
        continue;
      }
      buffer += character;
      index += 1;
      continue;
    }
    if (character === "\n" || character === "\r") {
      const hard = / {2,}$/.test(buffer);
      const ending = source.startsWith("\r\n", index) ? "\r\n" : character;
      index += ending.length;
      while (source[index] === " " || source[index] === "\t") index++;
      lineBreak(hard, ending);
      continue;
    }
    if (character === "&") {
      const entity = readEntity(source, index);
      if (entity) {
        buffer += entity[0];
        index += entity[1];
        continue;
      }
    }
    if (character === "`") {
      const run = /^`+/.exec(source.slice(index))![0];
      let search = index + run.length;
      let end = -1;
      while (search < source.length) {
        const next = source.indexOf("`", search);
        if (next < 0) break;
        const closing = /^`+/.exec(source.slice(next))![0];
        if (closing.length === run.length) {
          end = next;
          break;
        }
        search = next + closing.length;
      }
      if (end < 0) {
        buffer += run;
        index += run.length;
        continue;
      }
      let code = source.slice(index + run.length, end).replace(/\r\n|\r|\n/g, " ");
      if (
        /^ .*[^ ].* $|^ [^ ] $/s.test(code) ||
        (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "")
      ) {
        code = code.slice(1, -1);
      }
      flush();
      nodes.push(element("code", { dataInlineCode: "" }, [text(code)]));
      index = end + run.length;
      continue;
    }
    if (character === "<") {
      const autolink = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\x00-\x20]*)>/.exec(
        source.slice(index),
      );
      const email =
        /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/.exec(
          source.slice(index),
        );
      if (autolink || email) {
        flush();
        const value = (autolink ?? email)![1]!;
        nodes.push(
          element("a", { href: normalizeUri(autolink ? value : `mailto:${value}`) }, [text(value)]),
        );
        index += (autolink ?? email)![0].length;
        continue;
      }
      INLINE_HTML.lastIndex = index;
      const html = INLINE_HTML.exec(source);
      if (html) {
        flush();
        nodes.push({ type: "raw", value: html[0] });
        line += (html[0].match(/\n/g) ?? []).length;
        index += html[0].length;
        continue;
      }
    }
    const previous = source[index - 1] ?? "";
    if (
      /[hH]/.test(character)
        ? !/[A-Za-z]/.test(previous)
        : /[wW]/.test(character) && /^$|[\s*_~(]/.test(previous)
    ) {
      const literal = readAutolinkLiteral(source, index, brackets.length > 0);
      if (literal) {
        flush();
        nodes.push(element("a", { href: normalizeUri(literal.href) }, [text(literal.label)]));
        index += literal.label.length;
        continue;
      }
    }
    if (character === ":" && source[index - 1] !== ":") {
      const citation = readDirective(source, index, FILE_CITATION);
      const followUp = citation ? undefined : readDirective(source, index, FOLLOW_UP);
      const directive = citation ?? followUp;
      if (directive) {
        flush();
        const raw = source.slice(index, directive.end);
        if (citation) {
          const link = resolveCodexFileCitationLink(directive.attributes);
          nodes.push(
            link
              ? element("a", { href: linkHref(link.href), dataCitation: raw }, [text(link.label)])
              : text(raw),
          );
        } else if (directive.attributes.prompt?.trim() && directive.label?.trim()) {
          nodes.push(element("span", {}, parseInline(directive.label, { ...options, leads: [] })));
        } else nodes.push(text(raw));
        index = directive.end;
        continue;
      }
    }
    if (character === "*" || character === "_" || character === "~") {
      let runEnd = index + 1;
      while (source[runEnd] === character) runEnd++;
      const run = source.slice(index, runEnd);
      const before =
        index > 0 ? Array.from(source.slice(Math.max(0, index - 2), index)).at(-1)! : "";
      const after = Array.from(source.slice(index + run.length, index + run.length + 2))[0] ?? "";
      const { left, right, beforePunctuation, afterPunctuation } = flanking(before, after);
      let canOpen = left;
      let canClose = right;
      if (character === "_") {
        canOpen = left && (!right || beforePunctuation);
        canClose = right && (!left || afterPunctuation);
      }
      const tildeOk =
        character !== "~" || run.length === 2 || (run.length === 1 && options.singleTilde);
      flush();
      const node = text(run);
      nodes.push(node);
      if (tildeOk && (canOpen || canClose)) {
        delimiters.push({
          node,
          character,
          length: run.length,
          remaining: run.length,
          canOpen,
          canClose,
        });
      }
      index += run.length;
      continue;
    }
    const footnote = character === "[" ? /^\[\^([^\]\s]+)\]/.exec(source.slice(index)) : null;
    const footnoteLabel = footnote ? normalizeLabel(footnote[1]!) : undefined;
    if (footnote && footnoteLabel && definitions.footnotes.has(footnoteLabel)) {
      flush();
      if (!definitions.footnoteOrder.includes(footnoteLabel))
        definitions.footnoteOrder.push(footnoteLabel);
      definitions.footnoteCounts.set(
        footnoteLabel,
        (definitions.footnoteCounts.get(footnoteLabel) ?? 0) + 1,
      );
      const number = String(definitions.footnoteOrder.indexOf(footnoteLabel) + 1);
      nodes.push(
        element("sup", {}, [
          element("a", { href: `#user-content-fn-${footnote[1]}` }, [text(number)]),
        ]),
      );
      index += footnote[0].length;
      continue;
    }
    if (character === "[" || (character === "!" && source[index + 1] === "[")) {
      flush();
      const image = character === "!";
      const value = image ? "![" : "[";
      nodes.push(text(value));
      brackets.push({
        index: nodes.length - 1,
        image,
        delimiters: delimiters.length,
        position: index + value.length,
        active: true,
      });
      index += value.length;
      continue;
    }
    if (character === "]") {
      flush();
      const opener = brackets.pop();
      if (!opener) {
        buffer += "]";
        index += 1;
        continue;
      }
      if (!opener.active) {
        buffer += "]";
        index += 1;
        continue;
      }
      const labelText = source.slice(opener.position, index);
      let target: { url: string; title?: string | undefined; end: number } | undefined;
      if (source[index + 1] === "(") target = readResource(source, index + 2);
      if (!target) {
        const reference = readLabel(source, index + 1);
        const key = reference && reference.label.trim() !== "" ? reference.label : labelText;
        const definition =
          labelText.startsWith("^") && !reference
            ? undefined
            : definitions.links.get(normalizeLabel(key));
        if (
          definition &&
          (!reference || reference.label.trim() !== "" || labelText.trim() !== "")
        ) {
          target = { ...definition, end: reference ? reference.end : index + 1 };
        }
      }
      if (!target) {
        buffer += "]";
        index += 1;
        continue;
      }
      processEmphasis(delimiters, opener.delimiters);
      const children = mergeText(nodes.splice(opener.index + 1));
      nodes.pop();
      if (opener.image) {
        nodes.push(
          element("img", {
            src: normalizeUri(target.url),
            alt: textContent(children),
            ...(target.title === undefined ? {} : { title: target.title }),
          }),
        );
      } else {
        nodes.push(element("a", { href: linkHref(target.url) }, children.map(insideLink)));
        for (const earlier of brackets) if (!earlier.image) earlier.active = false;
      }
      index = target.end;
      continue;
    }
    buffer += character;
    index += 1;
  }
  flush();
  processEmphasis(delimiters, 0);
  return mergeText(nodes);
}

/** A link's href; a drive path becomes the file URL the renderer resolves. */
const linkHref = (url: string) =>
  normalizeUri(/^[A-Za-z]:[\\/]/.test(url) ? `file:///${url.replaceAll("\\", "/")}` : url);

/** Inside a link, code is not a file chip and a citation reads as written. */
function insideLink(node: MarkdownNode): MarkdownNode {
  if (node.tagName === "a" && typeof node.properties?.dataCitation === "string") {
    return text(node.properties.dataCitation);
  }
  if (node.tagName === "code") delete node.properties?.dataInlineCode;
  if (node.children) node.children = node.children.map(insideLink);
  return node;
}

function mergeText(nodes: MarkdownNode[]): MarkdownNode[] {
  const merged: MarkdownNode[] = [];
  for (const node of nodes) {
    const last = merged.at(-1);
    if (node.type === "text" && node.properties === undefined) {
      if (node.value === "") continue;
      if (last?.type === "text" && last.properties === undefined) {
        last.value += node.value!;
        continue;
      }
    }
    merged.push(node);
  }
  return merged;
}

/** Bare absolute file paths in prose link to the file, outside links and raw anchors. */
function linkAbsoluteFilePaths(nodes: MarkdownNode[], state = { rawAnchors: 0 }): MarkdownNode[] {
  return nodes.flatMap((node): MarkdownNode[] => {
    if (node.type === "raw") {
      for (const [tag] of (node.value ?? "").matchAll(/<\/?a(?=[\s/>])[^>]*>/gi)) {
        state.rawAnchors = tag.startsWith("</")
          ? Math.max(0, state.rawAnchors - 1)
          : state.rawAnchors + 1;
      }
      return [node];
    }
    if (node.type === "element") {
      if (node.tagName !== "a" && node.tagName !== "code" && node.children) {
        node.children = linkAbsoluteFilePaths(node.children, state);
      }
      return [node];
    }
    if (state.rawAnchors > 0 || node.properties !== undefined || !node.value) return [node];
    const parts: MarkdownNode[] = [];
    let offset = 0;
    for (const { index, path } of absoluteFilePathMatches(node.value)) {
      if (index > offset) parts.push(text(node.value.slice(offset, index)));
      parts.push(element("a", { href: normalizeUri(path) }, [text(path)]));
      offset = index + path.length;
    }
    if (offset === 0) return [node];
    if (offset < node.value.length) parts.push(text(node.value.slice(offset)));
    return parts;
  });
}

const isImageNode = (node: MarkdownNode | undefined): boolean =>
  node?.tagName === "img" ||
  (node?.tagName === "a" && node.children?.length === 1 && isImageNode(node.children[0]));
const isBreak = (node: MarkdownNode | undefined) => node?.tagName === "br";
const endsLine = (node: MarkdownNode | undefined) =>
  node === undefined ||
  isBreak(node) ||
  (node.type === "text" && /\n[ \t]*$/.test(node.value ?? ""));
const startsLine = (node: MarkdownNode | undefined) =>
  node === undefined ||
  isBreak(node) ||
  (node.type === "text" && /^[ \t]*\n/.test(node.value ?? ""));

/** An image alone on its source line keeps that line, and a caption's trailing images get one. */
function breakLinesAroundImages(children: MarkdownNode[]): MarkdownNode[] {
  const nodes = children;
  if (!nodes.some(isImageNode)) return children;
  const ownsLine = (index: number) =>
    isImageNode(nodes[index]) && endsLine(nodes[index - 1]) && startsLine(nodes[index + 1]);
  let trailingStart: number | undefined;
  for (let index = nodes.length - 1; index >= 0; index--) {
    const node = nodes[index]!;
    if (isImageNode(node)) trailingStart = index;
    else if (!isBreak(node) && !(node.type === "text" && !node.value?.trim())) break;
  }
  const lineBreak = () => [element("br")];
  return nodes.flatMap((node, index): MarkdownNode[] => {
    const beforeTrailing =
      index + 1 === trailingStart &&
      !(node.type === "text" && !node.value?.trim() && endsLine(nodes[index - 1]));
    if (node.type !== "text") {
      return beforeTrailing && !isBreak(node) ? [node, ...lineBreak()] : [node];
    }
    const afterImage = ownsLine(index - 1);
    const beforeImage = ownsLine(index + 1);
    if (!afterImage && !beforeImage && !beforeTrailing) return [node];
    const parts: MarkdownNode[] = [];
    let value = node.value ?? "";
    if (afterImage) {
      value = value.replace(/^[ \t]*\n/, "");
      parts.push(...lineBreak());
    }
    const breakAfter = (beforeImage && /\n[ \t]*$/.test(value)) || beforeTrailing;
    if (breakAfter) value = value.replace(/[ \t]*(?:\n[ \t]*)?$/, "");
    if (value) parts.push(text(value));
    if (breakAfter) parts.push(...lineBreak());
    return parts;
  });
}

/** Typed indentation shows where the line's content does not already start blank. */
function settleLeads(nodes: MarkdownNode[]): MarkdownNode[] {
  return nodes.flatMap((node, index): MarkdownNode[] => {
    const lead = node.properties?.lead;
    if (typeof lead !== "string") return [node];
    const next = nodes
      .slice(index + 1)
      .find((candidate) => candidate.value !== "" || candidate.type !== "text");
    const firstText = (candidate: MarkdownNode | undefined): string | undefined =>
      candidate === undefined
        ? undefined
        : candidate.type === "text"
          ? candidate.value
          : candidate.tagName === "br"
            ? "\n"
            : firstText(candidate.children?.[0]);
    const start = firstText(next);
    return start === undefined || /^[ \t\r\n]/.test(start) ? [] : [text(lead)];
  });
}

const trimLines = (value: string) => value.replace(/[ \t]*(\r\n|\r|\n)[ \t]*/g, "$1");

function inlineNodes(source: string, options: InlineOptions & { readonly paragraph: boolean }) {
  let nodes = parseInline(source, options);
  nodes = linkAbsoluteFilePaths(nodes);
  if (options.paragraph) nodes = breakLinesAroundImages(nodes);
  if (options.leads) nodes = settleLeads(nodes);
  // A break renders as `<br>` and a line ending.
  nodes = nodes.flatMap((node) => (isBreak(node) ? [node, text("\n")] : [node]));
  return mergeText(
    nodes.map((node) => (node.type === "text" ? text(trimLines(node.value ?? "")) : node)),
  );
}

const GITHUB_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r\n|\r|\n|$)/i;

function wrap(nodes: MarkdownNode[], loose = false): MarkdownNode[] {
  const result: MarkdownNode[] = loose ? [text("\n")] : [];
  nodes.forEach((node, index) => {
    if (index > 0) result.push(text("\n"));
    result.push(node);
  });
  if (loose && nodes.length > 0) result.push(text("\n"));
  return result;
}

interface TreeState {
  readonly options: MarkdownTreeOptions;
}

function paragraphNodes(block: Extract<Block, { kind: "paragraph" }>, state: TreeState) {
  const source = block.lines
    .map((line, index) => line + (index < block.lines.length - 1 ? block.eols[index] || "\n" : ""))
    .join("");
  const leads = state.options.leadingWhitespace ? block.leads : undefined;
  const nodes = inlineNodes(source.replace(/[ \t]+$/, ""), {
    singleTilde: state.options.singleTilde ?? true,
    breaks: state.options.breaks ?? false,
    paragraph: block.heading === undefined,
    ...(leads ? { leads } : {}),
  });
  if (leads?.[0] && nodes[0]?.type === "text" && !/^[ \t]/.test(nodes[0].value ?? "")) {
    nodes.unshift(text(leads[0]));
  }
  return mergeText(nodes);
}

function blockNodes(block: Block, state: TreeState): MarkdownNode[] {
  const inline = (source: string) =>
    inlineNodes(source, {
      singleTilde: state.options.singleTilde ?? true,
      breaks: false,
      paragraph: false,
    });
  switch (block.kind) {
    case "paragraph": {
      const children = paragraphNodes(block, state);
      return [
        block.heading ? element(`h${block.heading}`, {}, children) : element("p", {}, children),
      ];
    }
    case "heading":
      return [element(`h${block.level}`, {}, inline(block.text.trim()))];
    case "hr":
      return [element("hr")];
    case "code": {
      const value = block.lines
        .map(
          (line, index) => line + (index < block.lines.length - 1 ? block.eols[index] || "\n" : ""),
        )
        .join("");
      const language = block.info.split(/\s/)[0];
      return [
        element("pre", {}, [
          element("code", language ? { className: [`language-${language}`] } : {}, [
            text(value ? `${value}\n` : ""),
          ]),
        ]),
      ];
    }
    case "html":
      return [
        {
          type: "raw",
          value: block.lines
            .map(
              (line, index) =>
                line + (index < block.lines.length - 1 ? block.eols[index] || "\n" : ""),
            )
            .join(""),
        },
      ];
    case "directive": {
      const template = resolveCodexArtifactTemplate(block.attributes);
      if (!template) return [element("p", {}, [text(block.source)])];
      return [
        element("div", {
          dataCodexArtifactTemplate: "true",
          dataArtifactKind: template.artifactKind,
          dataDisplayName: template.displayName,
          ...(template.galleryKind === undefined ? {} : { dataGalleryKind: template.galleryKind }),
          dataSkillDirectory: template.skillDirectory,
          dataSkillName: template.skillName,
        }),
      ];
    }
    case "table": {
      const [header = [], ...body] = block.rows;
      const row = (cells: string[], tag: string) =>
        element(
          "tr",
          {},
          wrap(
            Array.from({ length: block.aligns }, (_, index) =>
              element(tag, {}, inline(cells[index] ?? "")),
            ),
            true,
          ),
        );
      const sections = [element("thead", {}, wrap([row(header, "th")], true))];
      if (body.length > 0)
        sections.push(
          element(
            "tbody",
            {},
            wrap(
              body.map((cells) => row(cells, "td")),
              true,
            ),
          ),
        );
      return [element("table", {}, wrap(sections, true))];
    }
    case "quote": {
      const children = block.children.flatMap((child) => blockNodes(child, state));
      const first = children[0];
      const head = first?.tagName === "p" ? first.children?.[0] : undefined;
      const marker = head?.type === "text" ? GITHUB_ALERT_MARKER.exec(head.value ?? "") : null;
      if (first && head && marker) {
        const remainder = head.value!.slice(marker[0].length);
        if (remainder.length > 0) head.value = remainder;
        else if (
          /[\r\n]$/.test(marker[0]) ||
          first.children!.length === 1 ||
          isBreak(first.children![1])
        ) {
          first.children!.shift();
          if (isBreak(first.children![0])) {
            first.children!.shift();
            const next = first.children![0];
            if (next?.type === "text") next.value = next.value!.replace(/^(?:\r\n|\r|\n)/, "");
            if (next?.value === "") first.children!.shift();
          }
          if (first.children!.length === 0) children.shift();
        }
      }
      return [element("blockquote", {}, wrap(children, true))];
    }
    case "list": {
      const items = block.children.map((item) =>
        listItem(item as Extract<Block, { kind: "item" }>, block.tight, state),
      );
      return [
        element(
          block.ordered ? "ol" : "ul",
          block.ordered && block.first !== 1 ? { start: block.first } : {},
          wrap(items, true),
        ),
      ];
    }
    case "item":
      return [listItem(block, true, state)];
    case "footnote":
      return [];
  }
}

function listItem(
  item: Extract<Block, { kind: "item" }>,
  tight: boolean,
  state: TreeState,
): MarkdownNode {
  const first = item.children[0];
  let checked: boolean | undefined;
  if (first?.kind === "paragraph") {
    const task = /^\[([ xX])\](?=[ \t]|$)/.exec(first.lines[0] ?? "");
    if (task && (first.lines[0]!.length > 3 || first.lines.length > 1)) {
      checked = task[1] !== " ";
      first.lines[0] = first.lines[0]!.slice(3).replace(/^[ \t]/, "");
      if (first.lines[0] === "" && first.lines.length > 1) {
        first.lines.shift();
        first.leads.shift();
        first.eols.shift();
      }
    }
  }
  const children: MarkdownNode[] = [];
  item.children.forEach((child, index) => {
    const nodes = blockNodes(child, state);
    if (!tight || index !== 0 || child.kind !== "paragraph") children.push(text("\n"));
    for (const node of nodes) {
      if (tight && child.kind === "paragraph" && node.tagName === "p")
        children.push(...node.children!);
      else children.push(node);
    }
  });
  const tail = item.children.at(-1);
  if (tail && (!tight || tail.kind !== "paragraph")) children.push(text("\n"));
  if (checked !== undefined) {
    const paragraph = children.find((node) => node.tagName === "p");
    const target = paragraph?.children ?? children;
    const offset = paragraph ? 0 : tight && first?.kind === "paragraph" ? 0 : 0;
    if (target.length > offset) target.splice(offset, 0, text(" "));
    target.splice(offset, 0, element("input", { type: "checkbox", checked, disabled: true }));
  }
  return element("li", {}, children);
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const RAW_TEXT_TAGS = /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)$/;
const CLOSES_PARAGRAPH = new Set(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp dd dt".split(
    " ",
  ),
);
const HTML_TOKEN =
  /<!--[\s\S]*?(?:-->|$)|<![^>]*(?:>|$)|<\?[^>]*(?:>|$)|<\/([A-Za-z][^\s/>]*)[^>]*>|<([A-Za-z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const HTML_ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function htmlProperties(source: string): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const match of source.matchAll(HTML_ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    const key = name.startsWith("data-")
      ? `data${name.slice(5).replace(/(?:^|-)([a-z])/g, (_, letter: string) => letter.toUpperCase())}`
      : name === "srcset"
        ? "srcSet"
        : name;
    if (!(key in properties))
      properties[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return properties;
}

interface RawState {
  /** The raw-text element whose content the tokenizer is reading, until its end tag. */
  tag?: string | undefined;
  /** That element while the parser still inserts into it. */
  element?: MarkdownNode | undefined;
  readonly closed: WeakSet<MarkdownNode>;
}

/**
 * Rebuilds elements from raw HTML spread across a parent's children, as hast-util-raw feeds the
 * tree to an HTML parser: markdown nodes arrive as tokens, raw HTML through the tokenizer, whose
 * raw-text state (inside `<script>`, `<style>`...) outlasts the element it opened.
 */
function reparseRaw(parent: MarkdownNode, state: RawState): MarkdownNode[] {
  const output: MarkdownNode[] = [];
  const overflow: MarkdownNode[] = [];
  const stack: MarkdownNode[] = [];
  let closed = false;
  const top = () => {
    while (stack.length > 0 && state.closed.has(stack.at(-1)!)) stack.pop();
    return stack.at(-1);
  };
  const append = (node: MarkdownNode) => {
    const target = top();
    if (closed && !target) overflow.push(node);
    else (target?.children ?? output).push(node);
  };
  // In the parser's text mode any end tag closes the raw-text element; the tokenizer stays raw.
  const endTextMode = () => {
    if (state.element && state.tag !== "plaintext") state.closed.add(state.element);
    if (state.tag !== "plaintext") state.element = undefined;
  };
  for (const child of parent.children ?? []) {
    if (child.type !== "raw") {
      if (state.element) {
        if (child.type === "text") state.element.children!.push(text(child.value ?? ""));
        else if (child.type === "element" && !VOID_TAGS.has(child.tagName!)) {
          state.element.children!.push(text(textContent([child])));
          endTextMode();
        }
        continue;
      }
      const spilled = child.type === "element" ? reparseRaw(child, state) : [];
      append(child);
      spilled.forEach(append);
      continue;
    }
    const value = child.value ?? "";
    let offset = 0;
    const pushText = (end: number) => {
      if (end > offset) append(text(decodeEntities(value.slice(offset, end))));
    };
    for (;;) {
      if (state.tag) {
        const close = state.tag === "plaintext" ? null : new RegExp(`</${state.tag}\\s*>`, "ig");
        if (close) close.lastIndex = offset;
        const match = close?.exec(value);
        const end = match ? match.index : value.length;
        const content = value.slice(offset, end);
        const decoded = /^(?:textarea|title)$/.test(state.tag) ? decodeEntities(content) : content;
        if (content) {
          if (state.element) state.element.children!.push(text(decoded));
          else append(text(decoded));
        }
        if (!match) {
          offset = value.length;
          break;
        }
        offset = match.index + match[0].length;
        endTextMode();
        state.tag = undefined;
        continue;
      }
      HTML_TOKEN.lastIndex = offset;
      const token = HTML_TOKEN.exec(value);
      if (!token) break;
      pushText(token.index);
      offset = token.index + token[0].length;
      const [whole, closing, opening, attributes] = token;
      if (opening !== undefined) {
        const tagName = opening.toLowerCase();
        if (CLOSES_PARAGRAPH.has(tagName)) {
          const paragraph = stack.map((node) => node.tagName).lastIndexOf("p");
          if (paragraph >= 0) stack.length = paragraph;
          else if (parent.tagName === "p" && !top()) closed = true;
        }
        const node = element(tagName, htmlProperties(attributes ?? ""));
        append(node);
        if (
          /^(?:pre|textarea|listing)$/.test(tagName) &&
          /^(?:\r\n|\r|\n)/.test(value.slice(offset))
        ) {
          offset += /^(?:\r\n|\r|\n)/.exec(value.slice(offset))![0].length;
        }
        if (!VOID_TAGS.has(tagName) && !whole.endsWith("/>")) {
          stack.push(node);
          if (RAW_TEXT_TAGS.test(tagName)) {
            state.tag = tagName;
            state.element = node;
          }
        }
      } else if (closing !== undefined) {
        const tagName = closing.toLowerCase();
        top();
        const at = stack.map((node) => node.tagName).lastIndexOf(tagName);
        if (at >= 0) stack.length = at;
        else if (tagName === "br") append(element("br"));
        else if (tagName === "p") {
          // `</p>` with no paragraph open makes an empty one; inside a paragraph it ends it.
          if (parent.tagName === "p" && !closed) {
            stack.length = 0;
            closed = true;
          } else append(element("p"));
        }
      }
    }
    pushText(value.length);
  }
  // This parent's own end tag ends text mode too.
  if (state.element && parent.type === "element") endTextMode();
  parent.children = output;
  // The paragraph's own end tag, met with no paragraph open, makes an empty one.
  if (closed) overflow.push(element("p"));
  return overflow;
}

const SANITIZE_TAGS = new Set(
  "a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd li ol p picture pre q rp rt ruby s samp section source span strike strong sub summary sup table tbody td tfoot th thead tr tt ul var".split(
    " ",
  ),
);
const TABLE_ONLY = new Set(["tbody", "td", "th", "thead", "tfoot", "tr"]);
const SRC_PROTOCOLS = ["http", "https", "file", "t3-context"];
const HREF_PROTOCOLS = [
  "http",
  "https",
  "irc",
  "ircs",
  "mailto",
  "xmpp",
  "file",
  "sandbox",
  "t3-citation",
  "t3-context",
  THREAD_LINK_PROTOCOL,
  ...LOCAL_FILE_LINK_SCHEMES,
];

function safeProtocol(value: string, protocols: readonly string[]): boolean {
  const colon = value.indexOf(":");
  const before = (character: string) => {
    const at = value.indexOf(character);
    return at > -1 && colon > at;
  };
  if (colon < 0 || before("/") || before("?") || before("#")) return true;
  return protocols.some((protocol) => colon === protocol.length && value.startsWith(protocol));
}

const normalizeHttpScheme = (url: string) =>
  url.replace(/^https?:/i, (scheme) => scheme.toLowerCase());
const COLOR_SCHEME_MEDIA = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i;

function normalizeLocalFileHref(href: string): string {
  if (/^sandbox:/i.test(href)) {
    return parseMarkdownSandboxFileLink(href) ? href.replace(/^sandbox:/i, "sandbox:") : "";
  }
  try {
    const url = new URL(href);
    return isLocalEditorFileUrl(url) ? url.href : href;
  } catch {
    return href;
  }
}

/** Image theme variants, local paths and link schemes as the renderer reads them, then the sanitizer. */
function sanitize(nodes: MarkdownNode[], inTable = false): MarkdownNode[] {
  return nodes.flatMap((node): MarkdownNode[] => {
    if (node.type !== "element") return node.type === "raw" ? [] : [node];
    const tagName = node.tagName!;
    // A template's content is an inert fragment the renderer never shows, so none of it counts.
    if (tagName === "script" || tagName === "template") return [];
    if (tagName === "picture") {
      const image = node.children?.find((child) => child.tagName === "img");
      for (const source of node.children ?? []) {
        if (source.tagName !== "source" || !image) continue;
        const media = source.properties?.media;
        const scheme =
          typeof media === "string"
            ? COLOR_SCHEME_MEDIA.exec(media)?.[1]?.toLowerCase()
            : undefined;
        const candidate = source.properties?.srcSet;
        const url =
          typeof candidate === "string"
            ? candidate.trim().split(/\s/, 1)[0]?.replace(/,+$/, "")
            : "";
        const key = scheme === "dark" ? "dataDarkSrc" : "dataLightSrc";
        if (scheme && url && image.properties?.[key] === undefined) {
          image.properties![key] = isWindowsDrivePathHref(url)
            ? `file:///${url.replaceAll("\\", "/")}`
            : url;
        }
      }
      if (node.children)
        node.children = node.children.filter((child) => child.tagName !== "source");
    }
    const children = sanitize(node.children ?? [], inTable || tagName === "table");
    if (!SANITIZE_TAGS.has(tagName) || (TABLE_ONLY.has(tagName) && !inTable)) return children;
    const properties = { ...node.properties };
    delete properties.dataLocalSrc;
    if (tagName === "img") {
      const src = properties.src;
      if (typeof src === "string" && isWindowsDrivePathHref(src)) properties.dataLocalSrc = src;
      for (const key of ["src", "dataDarkSrc", "dataLightSrc"]) {
        const value = properties[key];
        if (typeof value !== "string") continue;
        const normalized = normalizeHttpScheme(value);
        if (safeProtocol(normalized, SRC_PROTOCOLS)) properties[key] = normalized;
        else delete properties[key];
      }
    }
    if (tagName === "a" && typeof properties.href === "string") {
      const href = normalizeLocalFileHref(normalizeHttpScheme(properties.href));
      if (safeProtocol(href, HREF_PROTOCOLS)) properties.href = href;
      else delete properties.href;
    }
    return [{ ...node, properties, children }];
  });
}

const INSIGHT_OPEN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;

/** Rewrites `★ Insight ───` ... `───` callouts outside code, lists and quotes into quotes. */
function rewriteInsights(source: string, blocks: Block[]): string {
  const ranges: Array<{ start: number; end: number; code: boolean }> = [];
  const inspect = (block: Block) => {
    const code = block.kind === "code" || block.kind === "html";
    if (code || block.kind === "list" || block.kind === "quote") {
      ranges.push({ start: block.start, end: block.end, code });
    }
    if ("children" in block) block.children.forEach(inspect);
  };
  blocks.forEach(inspect);
  let indent: string | undefined;
  let offset = 0;
  let changed = false;
  const output = source.split(/(?<=\n)|(?<=\r)(?!\n)/u).map((line) => {
    const value = line.replace(/[\r\n]+$/u, "");
    const blocked = ranges.some(
      (range) =>
        offset >= range.start && offset < range.end && (indent === undefined || range.code),
    );
    offset += line.length;
    const opening = indent === undefined && !blocked ? INSIGHT_OPEN.exec(value) : null;
    const closing = indent !== undefined && !blocked ? INSIGHT_CLOSE.exec(value) : null;
    if (opening) {
      indent = opening[1] ?? "";
      changed = true;
      return ">" + line.slice(value.length);
    }
    if (closing && closing[1] === indent) {
      indent = undefined;
      return line.slice(value.length);
    }
    return indent !== undefined ? "> " + line : line;
  });
  return changed ? output.join("") : source;
}

/** The HTML-shaped tree chat markdown renders to. */
export function markdownTree(markdown: string, options: MarkdownTreeOptions = {}): MarkdownNode {
  return withDefinitions(() => {
    let blocks = parseMarkdownBlocks(markdown);
    if (options.insights && markdown.includes("★ Insight")) {
      const rewritten = rewriteInsights(markdown, blocks);
      if (rewritten !== markdown) {
        definitions = emptyDefinitions();
        blocks = parseMarkdownBlocks(rewritten);
      }
    }
    blocks = collectFootnotes(blocks);
    const state: TreeState = { options };
    const children = wrap(blocks.flatMap((block) => blockNodes(block, state)));
    const footnotes = footnoteSection(state);
    if (footnotes) children.push(text("\n"), footnotes);
    const root: MarkdownNode = { type: "root", children };
    if (options.html) {
      preserveBareAnchorPlaceholders(root);
      reparseRaw(root, { closed: new WeakSet() });
      root.children = sanitize(root.children!);
    }
    return root;
  });
}

function withDefinitions<A>(run: () => A): A {
  const previous = definitions;
  definitions = emptyDefinitions();
  try {
    return run();
  } finally {
    definitions = previous;
  }
}

/** Moves footnote definitions out of the document; they render after it, when referenced. */
function collectFootnotes(blocks: Block[]): Block[] {
  return blocks.filter((block) => {
    if ("children" in block) block.children = collectFootnotes(block.children);
    if (block.kind !== "footnote") return true;
    if (!definitions.footnotes.has(block.label))
      definitions.footnotes.set(block.label, block.children);
    return false;
  });
}

/** GFM lists referenced footnotes after the document, each with links back to its references. */
function footnoteSection(state: TreeState): MarkdownNode | undefined {
  const items: MarkdownNode[] = [];
  // Footnote bodies may reference further footnotes, which join the list.
  for (let index = 0; index < definitions.footnoteOrder.length; index++) {
    const label = definitions.footnoteOrder[index]!;
    const content = (definitions.footnotes.get(label) ?? []).flatMap((block) =>
      blockNodes(block, state),
    );
    const backrefs: MarkdownNode[] = [];
    for (
      let reference = 1;
      reference <= (definitions.footnoteCounts.get(label) ?? 0);
      reference++
    ) {
      if (reference > 1) backrefs.push(text(" "));
      const number = reference > 1 ? [element("sup", {}, [text(String(reference))])] : [];
      backrefs.push(element("a", { href: `#user-content-fnref-${label}` }, [text("↩"), ...number]));
    }
    const last = content.at(-1);
    if (last?.tagName === "p") {
      const tail = last.children!.at(-1);
      if (tail?.type === "text") tail.value += " ";
      else last.children!.push(text(" "));
      last.children!.push(...backrefs);
    } else content.push(...backrefs);
    items.push(element("li", {}, wrap(content, true)));
  }
  if (items.length === 0) return undefined;
  return element("section", {}, [
    element("h2", {}, [text("Footnotes")]),
    text("\n"),
    element("ol", {}, wrap(items, true)),
    text("\n"),
  ]);
}

/** A bare `<a>` that nothing closes is a placeholder the reply typed, so it reads as text. */
function preserveBareAnchorPlaceholders(root: MarkdownNode) {
  const anchors: Array<MarkdownNode | null> = [];
  let rawTextTag: string | undefined;
  const visit = (node: MarkdownNode) => {
    if (node.type === "raw" && node.value !== undefined) {
      const tags = /<!--[\s\S]*?(?:-->|$)|<\/?[A-Za-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
      let offset = 0;
      while (rawTextTag !== "plaintext") {
        const matcher = rawTextTag ? new RegExp(`</${rawTextTag}\\s*>`, "gi") : tags;
        matcher.lastIndex = offset;
        const match = matcher.exec(node.value);
        if (!match) break;
        const [tag] = match;
        offset = matcher.lastIndex;
        if (rawTextTag) {
          rawTextTag = undefined;
          continue;
        }
        if (tag.startsWith("<!--")) continue;
        const opening = /^<([a-z]+)(?:\s|\/?>)/i.exec(tag)?.[1]?.toLowerCase();
        if (opening && RAW_TEXT_TAGS.test(opening)) rawTextTag = opening;
        else if (opening === "a")
          anchors.push(node.value === tag && /^<a\s*\/?>$/i.test(tag) ? node : null);
        else if (/^<\/a\s*>$/i.test(tag)) anchors.pop();
      }
    }
    node.children?.forEach(visit);
  };
  visit(root);
  for (const anchor of anchors) if (anchor) anchor.type = "text";
}

export type ChatMarkdownImageProperties = {
  readonly src?: unknown;
  readonly dataLocalSrc?: unknown;
  readonly dataDarkSrc?: unknown;
  readonly dataLightSrc?: unknown;
};

/** Keep the authored path for file links and normalize Windows separators for classification. */
export function chatMarkdownImageSource(
  properties?: ChatMarkdownImageProperties,
  theme?: "dark" | "light",
) {
  const themeSrc =
    theme === undefined
      ? undefined
      : properties?.[theme === "dark" ? "dataDarkSrc" : "dataLightSrc"];
  const localSrc = typeof themeSrc === "string" ? undefined : properties?.dataLocalSrc;
  const source =
    typeof themeSrc === "string"
      ? themeSrc
      : typeof localSrc === "string"
        ? localSrc
        : properties?.src;
  if (typeof source !== "string") return null;
  const authoredSrc = normalizeMarkdownLinkDestination(source);
  return {
    authoredSrc,
    classifiedSrc: typeof localSrc === "string" ? authoredSrc.replaceAll("\\", "/") : authoredSrc,
  };
}

/**
 * Every image source a reply shows: each image's fallback and its theme variants, so the images
 * are available to all viewers. Code, comments and scripts show none.
 */
export function chatMarkdownImageSources(markdown: string): Array<string> {
  const sources: Array<string> = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "element" && node.tagName === "img") {
      const properties = node.properties as ChatMarkdownImageProperties | undefined;
      const fallback = chatMarkdownImageSource(properties);
      if (fallback) sources.push(fallback.classifiedSrc);
      for (const theme of ["dark", "light"] as const) {
        if (typeof properties?.[theme === "dark" ? "dataDarkSrc" : "dataLightSrc"] !== "string")
          continue;
        const source = chatMarkdownImageSource(properties, theme);
        if (source) sources.push(source.classifiedSrc);
      }
    }
    node.children?.forEach(visit);
  };
  visit(markdownTree(markdown, { html: true }));
  return sources;
}

export interface MarkdownCodeBlock {
  readonly start: number;
  readonly end: number;
  readonly fence: string | undefined;
  readonly closed: boolean;
}

/** Code blocks at every depth, with the source range from their opening fence or indentation. */
export function markdownCodeBlocks(markdown: string): MarkdownCodeBlock[] {
  const found: MarkdownCodeBlock[] = [];
  const visit = (block: Block) => {
    if (block.kind === "code") {
      found.push({ start: block.start, end: block.end, fence: block.fence, closed: block.closed });
    }
    if ("children" in block) block.children.forEach(visit);
  };
  withDefinitions(() => parseMarkdownBlocks(markdown)).forEach(visit);
  return found;
}

/** The last root-level block, for callers that append to a reply. */
export function lastMarkdownBlock(markdown: string) {
  const block = withDefinitions(() => parseMarkdownBlocks(markdown)).at(-1);
  if (!block) return undefined;
  return {
    kind: block.kind,
    source: markdown.slice(block.start, block.end),
    closed: block.kind === "code" || block.kind === "html" ? block.closed : true,
  };
}

/** Reads a destination from `extractMarkdownLinkHrefs` as the markdown parser does. */
export function decodeMarkdownLinkEscapes(href: string): string {
  if (isWindowsAbsolutePath(href)) return decodeEntities(href);
  return href.includes("&") ? unescapeString(href) : href.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** Codex's inline citation and follow-up directives as the markdown they render to. */
export function renderCodexInlineDirectivesAsMarkdown(markdown: string): string {
  if (!markdown.includes(FILE_CITATION) && !markdown.includes(FOLLOW_UP)) return markdown;
  const code = markdownCodeBlocks(markdown);
  let rendered = "";
  let cursor = 0;
  let linkDepth = 0;
  let nextCode = 0;
  for (let index = 0; index < markdown.length; index++) {
    const character = markdown[index]!;
    // Ranges arrive in source order and the scan only moves forward.
    while (nextCode < code.length && code[nextCode]!.end <= index) nextCode++;
    const block = code[nextCode];
    if (block && index >= block.start) {
      index = block.end - 1;
      continue;
    }
    if (character === "\\") {
      index++;
      continue;
    }
    if (character === "`") {
      const run = /^`+/.exec(markdown.slice(index))![0];
      const close = markdown.indexOf(run, index + run.length);
      index = (close < 0 ? index : close) + run.length - 1;
      continue;
    }
    if (character === "[") linkDepth++;
    else if (character === "]") linkDepth = Math.max(0, linkDepth - 1);
    if (character !== ":" || markdown[index - 1] === ":") continue;
    const citation = readDirective(markdown, index, FILE_CITATION);
    const followUp = citation ? undefined : readDirective(markdown, index, FOLLOW_UP);
    const directive = citation ?? followUp;
    if (!directive) continue;
    let replacement: string | undefined;
    if (citation) {
      const link = linkDepth === 0 ? resolveCodexFileCitationLink(directive.attributes) : null;
      if (link) replacement = codexFileCitationMarkdown(link);
    } else if (directive.attributes.prompt?.trim() && directive.label?.trim()) {
      replacement = directive.label;
    }
    if (replacement !== undefined) {
      rendered += markdown.slice(cursor, index) + replacement;
      cursor = directive.end;
    }
    index = directive.end - 1;
  }
  return rendered + markdown.slice(cursor);
}
