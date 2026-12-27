function quoteScalars(frontmatter: string, shouldQuote: (value: string) => boolean): string {
  return frontmatter.replace(
    /^([\w-]+:[ \t]+)(\S[^\r\n]*)/gm,
    (line, prefix: string, value: string) => {
      const comment = value.search(/[ \t]#/);
      const raw = comment < 0 ? value : value.slice(0, comment);
      if (!shouldQuote(raw)) return line;
      const scalar = raw.trimEnd();
      return prefix + JSON.stringify(scalar) + value.slice(scalar.length);
    },
  );
}

/** Both CLIs accept plain descriptions with a colon before whitespace or line end. */
export function quoteColonPlainScalars(frontmatter: string): string {
  return quoteScalars(
    frontmatter,
    (value) =>
      /:(?:[ \t]|$)/.test(value) && !/^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(value),
  );
}

/** Claude also accepts single-line text like `argument-hint: [filename] [format]`. */
export function quoteSpecialValues(frontmatter: string): string {
  return quoteScalars(frontmatter, (value) => {
    // Preserve YAML syntax and leave unterminated quotes and collections malformed.
    if (/^["'#&*!]/.test(value) || /^[|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*$/.test(value)) {
      return false;
    }
    if (value.startsWith("[") && !value.includes("]")) return false;
    if (value.startsWith("{") && !value.includes("}")) return false;
    return /[{}[\]*&#!|>%@`]|:[ \t]/.test(value);
  });
}
