type Roster = {
  readonly id: string;
  readonly keywords: ReadonlyArray<string>;
};

export function resolveRosters<T extends Roster>(
  local: ReadonlyArray<T>,
  repo: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const rosters = new Map(repo.map((roster) => [roster.id, roster]));
  for (const roster of local) rosters.set(roster.id, roster);
  return [...rosters.values()];
}

const tokenPattern = /[\p{L}\p{M}\p{N}_]+(?:['’][\p{L}\p{M}\p{N}_]+)*|[^\s]/gu;
const wordPattern = /^[\p{L}\p{M}\p{N}_]/u;
const tokenize = (text: string) => text.normalize("NFC").toLowerCase().match(tokenPattern) ?? [];

function visibleLines(text: string) {
  const visible: string[] = [];
  let openingFence: string | undefined;
  let quoted = false;
  for (const line of text.split(/\r?\n/u)) {
    const [, fence, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line) ?? [];
    if (openingFence !== undefined) {
      if (fence?.startsWith(openingFence) && info?.trim() === "") openingFence = undefined;
    } else if (/^ {0,3}>/u.test(line)) {
      quoted = true;
      visible.push("");
    } else if (line.trim() === "") {
      quoted = false;
      visible.push("");
    } else if (!quoted) {
      if (fence === undefined) visible.push(line);
      else {
        openingFence = fence;
        visible.push("");
      }
    }
  }
  return visible
    .join("\n")
    .split(/\n\s*\n/u)
    .map(withoutInlineCode)
    .join("\n\n");
}

function withoutInlineCode(text: string): string {
  const ticks = [...text.matchAll(/`+/gu)];
  const nextByLength = new Map<number, number>();
  const closer = new Map<number, number>();
  for (let index = ticks.length - 1; index >= 0; index--) {
    const length = ticks[index]![0].length;
    const next = nextByLength.get(length);
    if (next !== undefined) closer.set(index, next);
    nextByLength.set(length, index);
  }
  let start = 0;
  let visible = "";
  for (let index = 0; index < ticks.length; index++) {
    const end = closer.get(index);
    if (end === undefined) continue;
    visible += text.slice(start, ticks[index]!.index) + "\n\n";
    start = ticks[end]!.index + ticks[end]![0].length;
    index = end;
  }
  return visible + text.slice(start);
}

function isNegated(tokens: ReadonlyArray<string>, index: number) {
  const preceding: string[] = [];
  for (let prior = index - 1; prior >= 0 && preceding.length < 4; prior--) {
    const token = tokens[prior]!;
    if (/^[.!?;]$/u.test(token)) break;
    if (wordPattern.test(token)) preceding.unshift(token.replace("’", "'"));
  }
  return preceding.some(
    (token, position) =>
      position >= preceding.length - 3 &&
      (["don't", "without", "skip", "avoid", "no"].includes(token) ||
        (token === "not" && preceding[position - 1] === "do")),
  );
}

export function matchRosters<T extends Roster>(
  text: string,
  local: ReadonlyArray<T>,
  repo: ReadonlyArray<T> = [],
  suppressedRosterIds: ReadonlyArray<string> = [],
): ReadonlyArray<T> {
  const suppressed = new Set(suppressedRosterIds);
  const localIds = new Set(local.map((roster) => roster.id));
  const candidates = resolveRosters(local, repo)
    .filter((roster) => !suppressed.has(roster.id))
    .flatMap((roster) => roster.keywords.map((keyword) => ({ roster, tokens: tokenize(keyword) })))
    .filter(({ tokens }) => tokens.length > 0)
    .sort(
      (left, right) =>
        right.tokens.length - left.tokens.length ||
        right.tokens.join("").length - left.tokens.join("").length ||
        Number(localIds.has(right.roster.id)) - Number(localIds.has(left.roster.id)) ||
        (left.roster.id < right.roster.id ? -1 : Number(left.roster.id !== right.roster.id)),
    );

  const found = new Map<string, T>();
  for (const paragraph of visibleLines(text).split(/\n\s*\n/u)) {
    const tokens = tokenize(paragraph);
    for (let index = 0; index < tokens.length; index++) {
      const match = candidates.find(({ tokens: keyword }) =>
        keyword.every((token, offset) => tokens[index + offset] === token),
      );
      if (match === undefined) continue;
      if (!isNegated(tokens, index)) found.set(match.roster.id, match.roster);
      index += match.tokens.length - 1;
    }
  }
  return [...found.values()];
}
