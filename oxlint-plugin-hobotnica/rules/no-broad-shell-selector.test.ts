import { describe } from "@effect/vitest";
import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-broad-shell-selector");

describe("hobotnica/no-broad-shell-selector", () => {
  rule.invalid(
    "rejects the entire shell and its thread index",
    `
    useCockpitStore((state) => state.shell);
    useCockpitStore(s => s.shell.threadsById);
  `,
    undefined,
    2,
  );
  rule.invalid(
    "catches block returns, destructuring and static bracket reads",
    `
    useCockpitStore(function ({shell: s}) { return s["threadsById"]; });
    useCockpitStore(({shell: {threadsById}}) => enabled ? threadsById : null);
  `,
    undefined,
    2,
  );
  rule.invalid(
    "keeps shallow selections narrow",
    `
    useCockpitStore(useShallow(state => ({all:state.shell.threadsById})));
    useCockpitStore(useShallow(state => [state.shell]));
  `,
    undefined,
    2,
  );
  rule.invalid(
    "checks possible return values of logical and conditional expressions",
    `
    useCockpitStore(s => enabled && s.shell);
    useCockpitStore(s => s.shell.threadsById || fallback);
    useCockpitStore(s => fallback ?? s.shell);
    useCockpitStore(s => s.shell ?? fallback);
    useCockpitStore(s => enabled ? null : ready && s.shell.threadsById);
  `,
    undefined,
    5,
  );
  rule.invalid(
    "follows local const aliases and destructuring through nested blocks",
    `
    useCockpitStore(s => { const { threadsById } = s.shell; return threadsById; });
    useCockpitStore(s => { const state = s; const shell = state.shell; return shell; });
    useCockpitStore(s => { const { shell: { threadsById: rows } } = s; if (enabled) { return rows; } });
    useCockpitStore(s => { if (enabled) { const s = other; return s.shell; } return s.shell; });
    useCockpitStore(({ ["shell"]: value }) => value);
    useCockpitStore(s => { const a = enabled ? s.shell : other, b = a.threadsById; return b; });
    useCockpitStore(s => { const rows = enabled && s.shell.threadsById; return { rows }; });
  `,
    undefined,
    7,
  );
  rule.valid(
    "distinguishes dynamic keys, lexical shadows and guard-only reads",
    `
    const shell = "other";
    useCockpitStore(({ [shell]: value }) => value);
    useCockpitStore(s => { const { [shell]: value } = s; return value; });
    useCockpitStore(s => { if (enabled) { const s = other; return s.shell; } return null; });
    useCockpitStore(({ shell }) => { { const shell = other; return shell; } });
    useCockpitStore(s => { const rows = s.shell.threadsById; if (enabled) { const rows = other; return rows; } return rows[id]; });
    useCockpitStore(s => s.shell && s.shell.synchronized);
    useCockpitStore(s => s.shell.threadsById ? s.shell.cursor : null);
  `,
  );
  rule.valid(
    "allows individual fields, derived values and imperative reads",
    `
    useCockpitStore(({shell}) => shell.synchronized);
    useCockpitStore(s => s.shell.threadsById[id]?.title);
    useCockpitStore(useShallow(s => ids.map(id => s.shell.threadsById[id])));
    useCockpitStore(s => selectCount(s.shell));
    useCockpitStore(s => { const find = () => { return s.shell; }; return find().cursor; });
    useCockpitStore.getState().shell;
    useOtherStore(s => s.shell);
  `,
  );
});
