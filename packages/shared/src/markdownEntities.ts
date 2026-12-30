/**
 * Core AST nodes, HTML5 entity decoding, URI normalization, and directive tail parsing
 * shared across the markdownText extraction pipeline.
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
  /** Parse raw HTML into extraction elements and allowlist media/link protocols. */
  readonly html?: boolean;
  /** `~one~` strikes through; users type `~/path`, so their messages turn it off. */
  readonly singleTilde?: boolean;
}

export interface Directive {
  readonly end: number;
  readonly label?: string;
  readonly attributes: Record<string, string | null>;
}

export interface DirectiveBracketCache {
  noClosingBracketFrom: number;
  unmatched?: Set<number>;
}

export const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
export const UNICODE_PUNCTUATION = /[\p{P}\p{S}]/u;
export const UNICODE_WHITESPACE = /\s/u;
export const MAX_NESTING_DEPTH = 64;
export const MAX_BARE_DESTINATION_PAREN_DEPTH = 32;

export const text = (value: string): MarkdownNode => ({ type: "text", value });

export const element = (
  tagName: string,
  properties: Record<string, unknown> = {},
  children: MarkdownNode[] = [],
): MarkdownNode => ({ type: "element", tagName, properties, children });

export function textContent(nodes: readonly MarkdownNode[]): string {
  return nodes.map((node) => node.value ?? textContent(node.children ?? [])).join("");
}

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
export function readEntity(source: string, index: number): [string, number] | undefined {
  ENTITY.lastIndex = index;
  const match = ENTITY.exec(source);
  if (!match) return undefined;
  if (match[3] !== undefined) {
    const named = NAMED_ENTITIES.get(match[3]);
    return named === undefined ? undefined : [named, match[0].length];
  }
  const code = parseInt(match[1] ?? match[2]!, match[1] === undefined ? 10 : 16);
  const valid = code !== 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return [valid ? String.fromCodePoint(code) : "\uFFFD", match[0].length];
}

export function decodeEntities(source: string): string {
  if (!source.includes("&")) return source;
  let out = "";
  for (let index = 0; index < source.length; index++) {
    const entity = source[index] === "&" ? readEntity(source, index) : undefined;
    if (entity) {
      out += entity[0];
      index += entity[1] - 1;
    } else out += source[index];
  }
  return out;
}

/** Backslash escapes and entities, as in link destinations, titles, and fence info. */
export function unescapeString(source: string): string {
  if (!source.includes("\\") && !source.includes("&")) return source;
  let out = "";
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (character === "\\" && ASCII_PUNCTUATION.test(source[index + 1] ?? "")) {
      out += source[++index];
      continue;
    }
    const entity = character === "&" ? readEntity(source, index) : undefined;
    if (entity) {
      out += entity[0];
      index += entity[1] - 1;
    } else out += character;
  }
  return out;
}

/** micromark's normalizeUri: percent-encode what a URL cannot hold, keeping valid escapes. */
export function normalizeUri(value: string): string {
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

export const normalizeLabel = (label: string) =>
  label
    .trim()
    .replace(/[\t\n\r ]+/g, " ")
    .toLowerCase()
    .toUpperCase();

const DIRECTIVE_NAME_END = /^(?:$|[\s\p{P}\p{S}])/u;
const DIRECTIVE_ATTRIBUTE =
  /\s*(?:([#.])([^\s"'<=>`{}#.]+)|([A-Za-z_:][\w.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<=>`{}]+)))?)\s*/y;

/** `[label]{attributes}` after a directive name at `index`, or undefined when malformed. */
export function readDirectiveTail(
  source: string,
  index: number,
  labelAllowed: boolean,
  brackets?: DirectiveBracketCache,
): Directive | undefined {
  let label: string | undefined;
  let cursor = index;
  if (source[cursor] === "[" && labelAllowed) {
    if (brackets && (cursor >= brackets.noClosingBracketFrom || brackets.unmatched?.has(cursor))) {
      return undefined;
    }
    let depth = 0;
    let sawClose = false;
    for (; cursor < source.length; cursor++) {
      if (source[cursor] === "\\") cursor++;
      else if (source[cursor] === "[") depth++;
      else if (source[cursor] === "]") {
        sawClose = true;
        if (--depth === 0) break;
      }
    }
    if (cursor >= source.length) {
      if (brackets) {
        if (!sawClose) {
          brackets.noClosingBracketFrom = Math.min(brackets.noClosingBracketFrom, index);
        } else {
          // Record every unclosed `[` in one pass so later directives do not rescan to EOF.
          const open: number[] = [];
          for (let scan = index; scan < source.length; scan++) {
            if (source[scan] === "\\") scan++;
            else if (source[scan] === "[") open.push(scan);
            else if (source[scan] === "]") open.pop();
          }
          const unmatched = (brackets.unmatched ??= new Set());
          for (const pos of open) unmatched.add(pos);
        }
      }
      return undefined;
    }
    label = source.slice(index + 1, cursor);
    cursor += 1;
  }
  const attributes: Record<string, string | null> = {};
  if (source[cursor] === "{") {
    cursor += 1;
    while (source[cursor] !== "}") {
      DIRECTIVE_ATTRIBUTE.lastIndex = cursor;
      const match = DIRECTIVE_ATTRIBUTE.exec(source);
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
  return {
    end: cursor,
    attributes,
    ...(label === undefined ? {} : { label }),
  };
}

export function readDirective(
  source: string,
  index: number,
  name: string,
  labelAllowed = true,
  brackets?: DirectiveBracketCache,
): Directive | undefined {
  if (!source.startsWith(name, index)) return undefined;
  const after = index + name.length;
  if (!DIRECTIVE_NAME_END.test(source.slice(after, after + 1)) || source[after] === "-")
    return undefined;
  if (source[after] === "_") return undefined;
  return readDirectiveTail(source, after, labelAllowed, brackets);
}
