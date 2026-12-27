import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShell, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { useFleetChildShells } from "./useFleetChildShells.ts";

describe("useFleetChildShells", () => {
  let root: Root;
  useCockpitTestRoot((view) => {
    root = view.root;
  });

  it("only rerenders on matching child arrival, change or removal and shares the empty selection", () => {
    const reads: ReturnType<typeof useFleetChildShells>[] = [];
    function Probe({ agents }: { agents: Parameters<typeof useFleetChildShells>[0] }) {
      const shells = useFleetChildShells(agents);
      reads.push(shells);
      return null;
    }
    const render = (agents: Parameters<typeof useFleetChildShells>[0]) =>
      act(() => root.render(createElement(Probe, { agents })));
    const replace = (threadsById: ReturnType<typeof useFleetChildShells>) =>
      act(() => useCockpitStore.setState((state) => ({ shell: { ...state.shell, threadsById } })));
    const child = makeThreadShell("child");
    const other = makeThreadShell("other");
    render([]);
    const empty = reads[0];
    replace({ other });
    expect(reads).toHaveLength(1);
    render([{ childThreadId: "child" }, { childThreadId: null }]);
    replace({ other, child });
    expect(reads.at(-1)).toEqual({ child });
    const count = reads.length;
    replace({ other: { ...other, itemCount: 1 }, child });
    expect(reads).toHaveLength(count);
    replace({ other, child: { ...child, title: "Updated" } });
    expect(reads.at(-1)?.child?.title).toBe("Updated");
    replace({ other });
    expect(reads.at(-1)).toBe(empty);
    render(["other"]);
    expect(reads.at(-1)).toEqual({ other });
    render([{ childThreadId: null }]);
    expect(reads.at(-1)).toBe(empty);
  });
});
