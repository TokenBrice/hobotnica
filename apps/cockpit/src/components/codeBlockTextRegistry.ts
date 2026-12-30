const codeBlockTexts = new WeakMap<Element, string>();

/** Remembers a rendered block's full source, which folding and line numbers hide from the DOM. */
export function registerCodeBlockSourceText(element: Element, text: string): () => void {
  codeBlockTexts.set(element, text);
  return () => {
    codeBlockTexts.delete(element);
  };
}

export function getCodeBlockSourceText(element: Element | null): string | null {
  return element === null ? null : (codeBlockTexts.get(element) ?? null);
}
