import { matchesLetterShortcut, type ForwardedShortcutEvent } from "./cockpitHelpers.ts";
import type { SynapticLens } from "./workspaceTypes.ts";

export const SHORTCUT = {
  constellation: "Ctrl+1",
  synapse: "Ctrl+2",
  council: "Ctrl+3",
  triage: "Ctrl+4",
  grid: "Ctrl+5",
  threads: "Ctrl+B",
  palette: "Ctrl+E",
  settings: "Ctrl+S",
  model: "Ctrl+G",
  search: "Ctrl+F",
  composer: "Ctrl+Space",
  fleet: "Ctrl+D",
  inspector: "Ctrl+Backquote",
  plan: "Ctrl+T",
  focus: "Ctrl+Shift+F",
  halfTile: "Ctrl+Shift+T",
  pin: "Ctrl+Shift+B",
  oldest: "Ctrl+Shift+G",
  inbox: "Ctrl+Shift+4",
  back: "Ctrl+Shift+S",
  approve: "Ctrl+Shift+A",
  deny: "Ctrl+Shift+D",
  nextPane: "Ctrl+PageDown",
  prevPane: "Ctrl+PageUp",
} as const;

type Command = keyof typeof SHORTCUT;
const aliases: Partial<Record<Command, readonly string[]>> = {
  constellation: ["Alt+Q", "Alt+Shift+1"],
  synapse: ["Alt+W", "Alt+Shift+2"],
  council: ["Alt+C", "Alt+Shift+3"],
  triage: ["Alt+A", "Alt+Shift+4"],
  grid: ["Alt+E", "Alt+Shift+5"],
  palette: ["Ctrl+K", "Meta+K"],
  settings: ["Ctrl+,", "Meta+,"],
  threads: ["Meta+B"],
  model: ["Alt+M"],
  search: ["Alt+1"],
  composer: ["Alt+2"],
  fleet: ["Alt+3"],
  inspector: ["Alt+4"],
  plan: ["Alt+T"],
  halfTile: ["Alt+]"],
  pin: ["Alt+P"],
  oldest: ["Alt+U"],
  inbox: ["Alt+I"],
  back: ["Alt+R"],
  approve: ["Alt+Y"],
  deny: ["Alt+D"],
};

const bindings = (Object.keys(SHORTCUT) as Command[]).flatMap((command) =>
  [SHORTCUT[command], ...(aliases[command] ?? [])].map((chord) => {
    const parts = chord.split("+");
    const symbol = parts.at(-1)!;
    const key = symbol === "Space" ? " " : symbol === "Backquote" ? "`" : symbol.toLowerCase();
    const physical = /^[1-5]$/u.test(key)
      ? "Digit" + key
      : symbol === "Backquote" || symbol === "PageUp" || symbol === "PageDown"
        ? symbol
        : null;
    const code =
      key === "]"
        ? "BracketRight"
        : key === ","
          ? "Comma"
          : key === " "
            ? "Space"
            : symbol === "PageUp" || symbol === "PageDown"
              ? symbol
              : "Key" + symbol;
    return {
      command,
      physical,
      code,
      shortcut: {
        key,
        ctrlKey: parts[0] === "Ctrl",
        metaKey: parts[0] === "Meta",
        altKey: parts[0] === "Alt",
        shiftKey: parts.includes("Shift"),
      },
    };
  }),
);

export function workspaceCommand(event: ForwardedShortcutEvent) {
  if (!event.ctrlKey && !event.metaKey && !event.altKey) return undefined;
  return bindings.find(
    ({ shortcut, physical, code }) =>
      event.ctrlKey === shortcut.ctrlKey &&
      event.altKey === shortcut.altKey &&
      event.metaKey === shortcut.metaKey &&
      event.shiftKey === shortcut.shiftKey &&
      (physical === null
        ? (code === "BracketRight" && event.code === code) ||
          matchesLetterShortcut(event, shortcut.key, code)
        : event.code === physical ||
          event.key.toLowerCase() === shortcut.key ||
          (!event.code && event.key === shortcut.key)),
  )?.command;
}

export function shortcutLens(
  command: Command | undefined,
  event: ForwardedShortcutEvent,
  current: SynapticLens,
): SynapticLens | undefined {
  if (command === "council" && event.altKey && !event.shiftKey && current === "council")
    return "synapse";
  switch (command) {
    case "constellation":
    case "synapse":
    case "council":
    case "triage":
    case "grid":
      return command;
    default:
      return undefined;
  }
}

// Rendered boards can request navigation. Only controls in the host palette may decide requests.
export const boardShortcuts = bindings
  .filter(({ command }) => command !== "approve" && command !== "deny")
  .map(({ shortcut }) => shortcut);
