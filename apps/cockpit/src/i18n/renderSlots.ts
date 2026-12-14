import { createElement, Fragment, type ReactNode } from "react";

export function renderWithSlot(template: string, slot: ReactNode): ReactNode {
  const [before, after = ""] = template.split("\0");
  return createElement(Fragment, null, before, slot, after);
}

export function renderWithTwoSlots(
  template: string,
  first: ReactNode,
  second: ReactNode,
): ReactNode {
  const firstIndex = template.indexOf("\u0001");
  const secondIndex = template.indexOf("\u0002");
  if (firstIndex === -1 || secondIndex === -1) return template;
  if (firstIndex < secondIndex) {
    return createElement(
      Fragment,
      null,
      template.slice(0, firstIndex),
      first,
      template.slice(firstIndex + 1, secondIndex),
      second,
      template.slice(secondIndex + 1),
    );
  }
  return createElement(
    Fragment,
    null,
    template.slice(0, secondIndex),
    second,
    template.slice(secondIndex + 1, firstIndex),
    first,
    template.slice(firstIndex + 1),
  );
}
