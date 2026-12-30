import type { TdHTMLAttributes } from "react";

import type { LocalMarkdownMedia } from "./sanitizeBridge.ts";

export type MarkdownContainerTag =
  | "ul"
  | "ol"
  | "li"
  | "blockquote"
  | "table"
  | "thead"
  | "tbody"
  | "tr"
  | "th"
  | "td"
  | "details"
  | "summary"
  | "div"
  | "p"
  | "span"
  | "a"
  | "em"
  | "strong"
  | "del"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "h5"
  | "h6";

export type MarkdownSegment =
  | { readonly key: string; readonly kind: "html"; readonly html: string }
  | {
      readonly key: string;
      readonly kind: "table";
      readonly html: string;
      readonly children?: ReadonlyArray<MarkdownSegment>;
    }
  | ({ readonly key: string; readonly kind: "local-media" } & LocalMarkdownMedia)
  | {
      readonly key: string;
      readonly kind: "code";
      readonly code: string;
      readonly language: string;
    }
  | {
      readonly key: string;
      readonly kind: "checkbox";
      readonly checked: boolean;
    }
  | {
      readonly key: string;
      readonly kind: "container";
      readonly tag: MarkdownContainerTag;
      readonly start?: number | undefined;
      readonly open?: boolean | undefined;
      readonly href?: string | undefined;
      readonly target?: string | undefined;
      readonly rel?: string | undefined;
      readonly cell?: Pick<TdHTMLAttributes<HTMLTableCellElement>, "colSpan" | "rowSpan"> & {
        readonly align?: "left" | "center" | "right" | undefined;
      };
      readonly children: ReadonlyArray<MarkdownSegment>;
    };
