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
