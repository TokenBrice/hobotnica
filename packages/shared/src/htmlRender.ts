import {
  HOBOTNICA_DARK_THEME_COLORS,
  HOBOTNICA_LIGHT_THEME_COLORS,
  type ThemeAppearance,
  type ThemeColors,
} from "./themePalettes.ts";

export const HTML_RENDER_TOOL_NAME = "html_render";
const HTML_RENDER_MIN_HEIGHT = 80;
const HTML_RENDER_MAX_HEIGHT = 2000;
// Live frame fit and screenshot capture share this cap.
export const HTML_RENDER_MAX_FIT_HEIGHT = 4_000;
export const HTML_RENDER_MAX_TITLE_LENGTH = 200;

export interface HtmlRenderReference {
  readonly attachmentId: string;
  readonly title: string;
  readonly height: number;
  readonly heights?: ReadonlyArray<readonly [width: number, height: number]>;
}

export const HTML_RENDER_COLUMN_WIDTH = 728;

const MAX_MEASURED_HEIGHTS = 24;

function readMeasuredHeights(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEASURED_HEIGHTS) {
    return undefined;
  }
  const heights = value.flatMap((entry) =>
    Array.isArray(entry) &&
    entry.length === 2 &&
    Number.isInteger(entry[0]) &&
    entry[0] >= 1 &&
    entry[0] <= 10_000 &&
    typeof entry[1] === "number" &&
    Number.isFinite(entry[1])
      ? [[entry[0] as number, clampHtmlRenderHeight(entry[1])] as const]
      : [],
  );
  return heights.length === value.length
    ? [...heights].sort((left, right) => left[0] - right[0])
    : undefined;
}

export function readHtmlRenderReference(value: unknown): HtmlRenderReference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { attachmentId, title, height, heights } = value as Record<string, unknown>;
  if (
    typeof attachmentId !== "string" ||
    attachmentId.length === 0 ||
    attachmentId.length > 256 ||
    typeof title !== "string" ||
    typeof height !== "number" ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  const measured = readMeasuredHeights(heights);
  return {
    attachmentId,
    title: title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "HTML",
    height: clampHtmlRenderHeight(height),
    ...(measured === undefined ? {} : { heights: measured }),
  };
}

export function clampHtmlRenderHeight(height: number): number {
  return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.round(height)));
}

export interface HtmlRenderFonts {
  readonly sans: string;
  readonly mono: string;
}

const HTML_RENDER_DEFAULT_FONTS: HtmlRenderFonts = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  // Concrete names only: some engines alias `ui-monospace` to the proportional UI font.
  mono: '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
};

/** Arial-metric substitutes keep measured wrapping close to client system fonts. */
export const HTML_RENDER_MEASURE_FONTS: HtmlRenderFonts = {
  sans: '"Liberation Sans", Arimo, Arial, Helvetica, sans-serif',
  mono: '"Liberation Mono", Cousine, Menlo, Consolas, monospace',
};

export interface HtmlRenderTheme {
  readonly appearance: ThemeAppearance;
  readonly variables: Readonly<Record<string, string>>;
}

const FIXED_COLORS = {
  light: {
    success: "#10b981",
    successForeground: "#047857",
    info: "#3b82f6",
    infoForeground: "#1d4ed8",
    chart: ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
  },
  dark: {
    success: "#10b981",
    successForeground: "#34d399",
    info: "#3b82f6",
    infoForeground: "#60a5fa",
    chart: ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
  },
} as const;

/** Uses app tokens, except --accent is the brand color rather than a neutral hover surface. */
export function htmlRenderTheme(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  fonts: HtmlRenderFonts = HTML_RENDER_DEFAULT_FONTS,
): HtmlRenderTheme {
  const fixed = FIXED_COLORS[appearance];
  return {
    appearance,
    variables: {
      "--background": colors.canvas,
      "--foreground": colors.text,
      "--muted": colors.muted,
      "--muted-foreground": colors.mutedForeground,
      "--card": colors.surface,
      "--card-foreground": colors.text,
      "--popover": colors.surfaceOverlay,
      "--popover-foreground": colors.text,
      "--secondary": colors.secondary,
      "--secondary-foreground": colors.secondaryForeground,
      "--border": colors.border,
      "--input": colors.input,
      "--ring": colors.focus,
      "--primary": colors.messageAction,
      "--primary-foreground": colors.messageActionForeground,
      "--accent": colors.accent,
      "--accent-foreground": colors.accentForeground,
      "--accent-surface": colors.accentSurface,
      "--accent-surface-foreground": colors.accentSurfaceForeground,
      "--destructive": colors.error,
      "--destructive-foreground": colors.errorForeground,
      "--destructive-surface": colors.errorSurface,
      "--warning": colors.warning,
      "--warning-foreground": colors.warningForeground,
      "--warning-surface": colors.warningSurface,
      "--success": fixed.success,
      "--success-foreground": fixed.successForeground,
      "--info": fixed.info,
      "--info-foreground": fixed.infoForeground,
      "--code-background": colors.codeBackground,
      "--code-foreground": colors.codeForeground,
      "--chart-1": colors.accent,
      ...Object.fromEntries(fixed.chart.map((color, index) => [`--chart-${index + 2}`, color])),
      "--radius": "0.625rem",
      "--font-sans": fonts.sans,
      "--font-mono": fonts.mono,
    },
  };
}

export const HTML_RENDER_THEME_GUIDE = [
  ":root theme vars replace fixed colors. Prefix names with --.",
  "background, foreground, muted, card, popover, secondary, border, ring, primary, accent, destructive, warning, success, info, code-background, chart-1 to chart-6, radius, font-sans, font-mono.",
  "Most add -foreground. Accent/destructive/warning add -surface. Base CSS sets background/text/font.",
].join(" ");

export const HTML_RENDER_LAYOUT_GUIDE = [
  `Fluid width (${HTML_RENDER_COLUMN_WIDTH}px desktop, ~360px mobile). Overridable 8px gutter for rings/shadows.`,
  "Force transparent html/body/outer wrapper. No outer card/border/banner title/side padding.",
  "Inner boxes: 16px padding, var(--radius). Fixed px chart heights. Fit content.",
  "No viewport-height units or html/body height:100%.",
].join(" ");

const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
const OPEN_LINK_METHOD = "ui/open-link";
const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
const SHORTCUTS_METHOD = "hobotnica/notifications/shortcuts";
// Physical punctuation and digit keys, so guest shortcuts match across keyboard layouts.
const EVENT_CODE_SHORTCUT_KEYS: Readonly<Record<string, string>> = {
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Digit0: "0",
  Digit1: "1",
  Digit2: "2",
  Digit3: "3",
  Digit4: "4",
  Digit5: "5",
  Digit6: "6",
  Digit7: "7",
  Digit8: "8",
  Digit9: "9",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};
const KEY_DOWN_METHOD = "hobotnica/notifications/keydown";
const OPEN_IMAGE_METHOD = "hobotnica/notifications/open-image";
const BOARD_METHOD_PREFIX = "hobotnica/notifications/board-";

const legacyBridgeMethod = (method: string) => method.replace(/^hobotnica\//, "t3/");
const THEME_FRAGMENT_KEY = "hobotnica-theme";
const LEGACY_THEME_FRAGMENT_KEY = "t3-theme";

export function htmlRenderThemeFragment(theme: HtmlRenderTheme): string {
  return `#${THEME_FRAGMENT_KEY}=${encodeURIComponent(JSON.stringify(theme))}`;
}

const CONTAIN_SCROLL_FRAGMENT_KEY = "hobotnica-contain-scroll";

const BASE_CSS =
  "html{box-sizing:border-box;padding:8px;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}" +
  // Focus outlines paint inside the element, so the frame edge never clips them.
  ":where(:focus-visible){outline:2px solid var(--ring)}:focus-visible{outline-width:2px!important;outline-offset:-2px!important}" +
  ":where(img:not(a[href] img,button img,[data-hbt-choice] img)){cursor:zoom-in}" +
  "[data-hbt-choice]{user-select:none;cursor:pointer}" +
  '[data-hbt-choice][data-hbt-state="pick"]{box-shadow:inset 0 0 0 2px var(--success)}' +
  '[data-hbt-choice][data-hbt-state="reject"]{box-shadow:inset 0 0 0 2px var(--destructive);opacity:0.55}';

function rootRule(theme: HtmlRenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `:root{color-scheme:${theme.appearance};${declarations}}`;
}

// Native scrollIntoView also scrolls every scroller outside a framed page, such as the chat around an
// inline render. In a contained frame, it scrolls each scroller inside the page and then the page's own
// viewport, innermost first, aligning the target as the browser would (block, inline, scroll-margin,
// scroll-padding, clamped offsets), and stops there. A fixed target or ancestor leaves the viewport alone.
const CONTAINED_SCROLL_INTO_VIEW = `Element.prototype.scrollIntoView=function(v){var o=v!==null&&(typeof v==="object"||typeof v==="function")?v:{block:v===undefined||v===null||v?"start":"end"},B=o.block||"start",I=o.inline||"nearest",H=o.behavior||"auto",m=function(z){return parseFloat(z)||0;},g=getComputedStyle(this),r=this.getBoundingClientRect(),t=r.top-m(g.scrollMarginTop),b=r.bottom+m(g.scrollMarginBottom),l=r.left-m(g.scrollMarginLeft),R=r.right+m(g.scrollMarginRight),x=0,y=0,e=this,f=g.position==="fixed",d=function(a,z,lo,hi,k){var L=z-a>hi-lo;return k==="start"?a-lo:k==="end"?z-hi:k==="center"?(a+z-lo-hi)/2:a<lo&&z>hi?0:a<lo?L?z-hi:a-lo:z>hi?L?a-lo:z-hi:0;},w=function(top,left,c,s,go){var p=function(n){return m(s["scrollPadding"+n]);},n=s.direction==="rtl"?c.clientWidth-c.scrollWidth:0,dy=d(t-y,b-y,top+p("Top"),top+c.clientHeight-p("Bottom"),B),dx=d(l-x,R-x,left+p("Left"),left+c.clientWidth-p("Right"),I);dy=Math.max(-c.scrollTop,Math.min(c.scrollHeight-c.clientHeight-c.scrollTop,dy));dx=Math.max(n-c.scrollLeft,Math.min(n+c.scrollWidth-c.clientWidth-c.scrollLeft,dx));if(dx||dy)go({left:dx,top:dy,behavior:H});x+=dx;y+=dy;},u=document.scrollingElement||document.documentElement;while(!f){e=e.parentElement||(e.getRootNode&&e.getRootNode().host);if(!e)break;if(e===u||e===document.documentElement)continue;var h=getComputedStyle(document.documentElement),s=getComputedStyle(e),c=e.getBoundingClientRect();if(e===document.body&&h.overflowX+h.overflowY==="visiblevisible")continue;if(/auto|scroll|hidden/.test(s.overflowX+s.overflowY))w(c.top+e.clientTop,c.left+e.clientLeft,e,s,e.scrollBy.bind(e));f=s.position==="fixed";}if(!f)w(0,0,u,getComputedStyle(u),window.scrollBy.bind(window));};`;

const UNSAFE_THEME_VALUE = /[\\;{}<>![\]]|\/\*|url\s*\(/i;
const SAFE_THEME_VALUE =
  /^(?:[^"'()]|"[^"\r\n\f]*"|'[^'\r\n\f]*')+$|^(?:rgba?|hsla?)\((?:[\d.,%+\s/-]|deg|grad|rad|turn)+\)$/i;

const HOST_BRIDGE_SCRIPT = [
  "const doc=document,win=window;",
  "const on=(type,handler,capture)=>doc.addEventListener(type,handler,capture);",
  'const post=(method,params={})=>{if(win.parent!==win)win.parent.postMessage({jsonrpc:"2.0",method,params},"*");};',
  'const onHost=receive=>window.addEventListener("message",e=>{const d=e.data;',
  'if(e.source===window.parent&&d?.jsonrpc==="2.0")receive(d.method,d.params);});',
].join("");

const BOARD_BOOTSTRAP = [
  "let items=[],ready,frame;",
  `const attr="data-hbt-choice",choice="["+attr+"]",pressed="aria-pressed",prefix=${JSON.stringify(BOARD_METHOD_PREFIX)};`,
  'const defaults={role:"button",tabindex:0,[pressed]:false};',
  'function start(){if(!ready)post(prefix+"ready");ready=1}',
  "const get=()=>({items:items.map(i=>({label:i.id,...i}))});",
  "function set({items:next}){items=next.slice(0,64);start();",
  'frame??=requestAnimationFrame(()=>{frame=null;post(prefix+"selection-changed",get())})}',
  "win.hobotnicaBoard={setSelection:set,getSelection:get};",
  "function sync(reset){for(const el of doc.querySelectorAll(choice)){start();",
  "for(const k in defaults)if(!el.hasAttribute(k))el.setAttribute(k,defaults[k]);",
  "const data=el.dataset,id=data.hbtChoice,item=items.find(i=>i.id===id),state=item?.state;",
  'if(item)item.label??=(data.hbtLabel||el.getAttribute("aria-label")||el.textContent.trim()||id).slice(0,120);',
  "if(state||reset){if(state)data.hbtState=state;else delete data.hbtState;",
  'el.setAttribute(pressed,state==="reject"?"mixed":state==="pick"?"true":"false")}}}',
  'const init=()=>sync();init();on("DOMContentLoaded",init);',
  "new MutationObserver(init).observe(doc,{subtree:true,childList:true,attributeFilter:[attr]});",
  'function toggle(e){if(e.defaultPrevented||e.button>0||e.key&&![" ","Enter"].includes(e.key))return;',
  'const el=e.composedPath().find(t=>t.matches?.(choice+",a[href],button,input,select,textarea,label,summary,[contenteditable]"));',
  "const data=el?.dataset,id=data?.hbtChoice;if(!id)return;",
  "e.preventDefault();if(e.repeat)return;",
  "items=items.filter(i=>i.id!==id);",
  'if(data.hbtState!=="reject")items.push({id,state:e.shiftKey||data.hbtState==="pick"?"reject":"pick"});',
  "set({items});sync(true)}",
  'on("click",toggle);on("keydown",toggle);',
  'onHost((method,p)=>{if(method!==prefix+"set-selection"||!Array.isArray(p?.items))return;',
  "const restored=p.items.slice(0,64);items=restored.map(i=>({...i}));sync(true);",
  'win.dispatchEvent(new CustomEvent("hobotnica:board-sync",{detail:{items:restored}}))});',
].join("");

// Apply overridable theme CSS before paint and strip the fragment before routing; framed navigation uses the client.
// Forward shortcuts after page handlers; text fields retain their keys. An old host only reads t3 notifications.
const BOOTSTRAP_SCRIPT = `(function(){var s=document.getElementById("${THEME_FRAGMENT_KEY}")||document.getElementById("${LEGACY_THEME_FRAGMENT_KEY}"),n=0,H=location.hash,P=/[#&](?:${CONTAIN_SCROLL_FRAGMENT_KEY}|t3-contain-scroll)(?:&|$)/.test(H),m=/[#&]${THEME_FRAGMENT_KEY}=([^&]*)/.exec(H),L=!m&&/[#&]${LEGACY_THEME_FRAGMENT_KEY}=([^&]*)/.exec(H);if(!s)return;${HOST_BRIDGE_SCRIPT}var b=${JSON.stringify(BASE_CSS)};function a(t){if(!t||typeof t!=="object"||!t.variables||typeof t.variables!=="object")return;var c=":root{color-scheme:"+(t.appearance==="light"?"light":"dark")+";";for(var k in t.variables){var v=t.variables[k];if(/^--[a-z0-9-]+$/.test(k)&&typeof v==="string"&&!(${UNSAFE_THEME_VALUE}).test(v)&&(${SAFE_THEME_VALUE}).test(v.trim()))c+=k+":"+v+";";}s.textContent=c+"}"+b;}try{var T=m||L;if(T){a(JSON.parse(decodeURIComponent(T[1])));history.replaceState(history.state,"",location.pathname+location.search);}}catch(e){}onHost(function(method,p){if(method===${JSON.stringify(HOST_CONTEXT_CHANGED_METHOD)}&&p&&p.styles)a({appearance:p.theme,variables:p.styles.variables});});on("click",function(e){var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]");}):null,u;if(!l)return;try{u=new URL(l.getAttribute("href"),document.baseURI);}catch(x){return;}if(!/^https?:$/.test(u.protocol)||u.href.split("#")[0]===location.href.split("#")[0])return;if(window.parent!==window){e.preventDefault();window.parent.postMessage({jsonrpc:"2.0",id:"hobotnica-link-"+(++n),method:${JSON.stringify(OPEN_LINK_METHOD)},params:{url:u.href,metaKey:e.metaKey,ctrlKey:e.ctrlKey}},"*");}else{l.setAttribute("target","_blank");l.setAttribute("rel","noopener");}},true);on("click",function(e){var t=e.composedPath()[0],l=t&&t.closest?t.closest("label,a[href],button,input,select,textarea"):null,c=l&&l.tagName==="LABEL"?l.control:null;if(e.isTrusted&&c&&document.activeElement!==c)c.focus({preventScroll:true});},true);if(window.parent!==window){if(P){${CONTAINED_SCROLL_INTO_VIEW}}var h,o,z=function(){var r=document.documentElement,v=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);if(v===h)return;h=v;post(${JSON.stringify(SIZE_CHANGED_METHOD)},{height:v});};if(window.ResizeObserver){o=new ResizeObserver(z);o.observe(document.documentElement);}on("DOMContentLoaded",function(){if(o&&document.body)o.observe(document.body);z();});window.addEventListener("load",z);window.addEventListener("click",function(e){var t=e.composedPath()[0],u;if(!e.isTrusted||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!t||t.tagName!=="IMG"||t.closest("a[href],button,[data-hbt-choice]"))return;u=t.currentSrc||t.src;if(u)setTimeout(function(){var g=[],i=-1;if(e.defaultPrevented)return;Array.prototype.forEach.call(document.images,function(m){var v=m.currentSrc||m.src;if(!v||m.closest("a[href],button,[data-hbt-choice]"))return;if(m===t)i=g.length;g.push({src:v,name:m.alt||m.title||""});});post(L?${JSON.stringify(legacyBridgeMethod(OPEN_IMAGE_METHOD))}:${JSON.stringify(OPEN_IMAGE_METHOD)},{src:u,name:t.alt||t.title||"",images:g,index:i});});});var K=[],B=[],C=${JSON.stringify(EVENT_CODE_SHORTCUT_KEYS)};onHost(function(method,p){if((method===${JSON.stringify(SHORTCUTS_METHOD)}||method===${JSON.stringify(legacyBridgeMethod(SHORTCUTS_METHOD))})&&p&&Array.isArray(p.shortcuts)&&Array.isArray(p.blocked)){if(!m)L=method!==${JSON.stringify(SHORTCUTS_METHOD)};K=p.shortcuts;B=p.blocked;}});window.addEventListener("keydown",function(e){var t=e.composedPath()[0],c=e.code||"",l=e.key.toLowerCase(),x=/^[a-z]$/.test(l)?[l]:[l,/^Key[A-Z]$/.test(c)?c.slice(3).toLowerCase():"",l==="+"&&!e.shiftKey&&!e.altKey&&!/^Digit/.test(c)?"":C.hasOwnProperty(c)?C[c]:""],f,m=function(s){return s&&s.metaKey===e.metaKey&&s.ctrlKey===e.ctrlKey&&s.shiftKey===e.shiftKey&&s.altKey===e.altKey&&x.indexOf(s.key)>-1;};if(!e.isTrusted||e.isComposing||e.getModifierState("AltGraph")&&!/^[a-z0-9]$/i.test(e.key)||t&&(t.isContentEditable||/^(?:INPUT|TEXTAREA|SELECT)$/.test(t.tagName))||!K.some(m)||B.some(m))return;f=function(v){window.removeEventListener("keydown",f);if(v!==e||e.defaultPrevented)return;e.preventDefault();post(L?${JSON.stringify(legacyBridgeMethod(KEY_DOWN_METHOD))}:${JSON.stringify(KEY_DOWN_METHOD)},{key:e.key,code:e.code,metaKey:e.metaKey,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,repeat:e.repeat});};window.addEventListener("keydown",f);setTimeout(function(){window.removeEventListener("keydown",f);});},true);}${BOARD_BOOTSTRAP}})();`;

// The tag patterns below stop at the next `<` outside a quoted value, so matching stays linear in
// the length of the document.
function bootstrapMarkup(markup: string): string {
  const dark = htmlRenderTheme(HOBOTNICA_DARK_THEME_COLORS, "dark");
  const light = htmlRenderTheme(HOBOTNICA_LIGHT_THEME_COLORS, "light");
  const defaultCss = `${rootRule(dark)}@media (prefers-color-scheme: light){${rootRule(light)}}${BASE_CSS}`;
  return [
    /<meta\s[^<>]*charset/i.test(markup.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    /<meta\s(?:[^"'<>]|"[^"]*"|'[^']*')*name\s*=\s*["']?viewport/i.test(markup)
      ? ""
      : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="${THEME_FRAGMENT_KEY}">${defaultCss}</style>`,
    `<script>${BOOTSTRAP_SCRIPT}</script>`,
  ].join("");
}

// Blank inert content without shifting offsets so it cannot receive the bootstrap.
const blankNonMarkup = (html: string) => {
  const scan = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
};

export function injectHtmlRenderBootstrap(html: string): string {
  const scan = blankNonMarkup(html);
  const markup = bootstrapMarkup(scan);
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + markup + html.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  return `<!doctype html><head>${markup}</head>${html}`;
}

const FILE_PREVIEW_SCROLL_METHOD = "hobotnica/notifications/file-preview-scroll";
const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "hobotnica/file-preview/restore-scroll";
const FILE_PREVIEW_SCROLL_RESTORED_METHOD = "hobotnica/notifications/file-preview-scroll-restored";

/**
 * Appended after a served workspace page so it lands at the end of the body without changing
 * the doctype. A preview frame is an opaque origin, so only the page can report and restore its
 * scroll position across the reload that follows each workspace change.
 */
export const FILE_PREVIEW_SCROLL_SCRIPT = `<script>(function(){var p=window.parent,f=0,L=1;if(p===window)return;addEventListener("scroll",function(){if(!f)f=requestAnimationFrame(function(){f=0;p.postMessage({jsonrpc:"2.0",method:L?${JSON.stringify(legacyBridgeMethod(FILE_PREVIEW_SCROLL_METHOD))}:${JSON.stringify(FILE_PREVIEW_SCROLL_METHOD)},params:{x:scrollX,y:scrollY}},"*");});},{passive:true});addEventListener("message",function(e){var d=e.data,q=d&&d.params;if(e.source!==p||!d||d.jsonrpc!=="2.0"||(d.method!==${JSON.stringify(FILE_PREVIEW_RESTORE_SCROLL_METHOD)}&&d.method!==${JSON.stringify(legacyBridgeMethod(FILE_PREVIEW_RESTORE_SCROLL_METHOD))})||!q||typeof q.x!=="number"||typeof q.y!=="number")return;L=d.method!==${JSON.stringify(FILE_PREVIEW_RESTORE_SCROLL_METHOD)}?1:0;scrollTo({left:q.x,top:q.y,behavior:"instant"});p.postMessage({jsonrpc:"2.0",method:L?${JSON.stringify(legacyBridgeMethod(FILE_PREVIEW_SCROLL_RESTORED_METHOD))}:${JSON.stringify(FILE_PREVIEW_SCROLL_RESTORED_METHOD)}},"*");});})();</script>`;
