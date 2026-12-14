import { useInterruptedFocus } from "../state/useInterruptedFocus.ts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  makeProjection,
  makeSubagentRecord,
  makeThreadShell,
  makeTelemetryEntry,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { CouncilCompare } from "./CouncilCompare.tsx";
import { resolveCouncilSeatKeys } from "../state/store/uiSlice.ts";
import { patchCouncilScopeMemory } from "../state/councilSessionCache.ts";

describe("Council seat identities", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));
  const get = useCockpitStore.getState;
  const owner = "thread-1";
  const telemetry = (id: string, childThreadId: string | null, waveId: string) =>
    makeTelemetryEntry({
      key: childThreadId ?? id,
      owningThreadId: owner,
      subagentId: id,
      childThreadId,
      waveId,
      title: "Report " + id,
    });
  const a = telemetry("task-a", "shared-child", "wave-a"),
    b = telemetry("task-b", null, "wave-b"),
    c = telemetry("task-c", null, "wave-b");
  const seed = () =>
    useCockpitStore.setState((s) => ({
      activeThreadId: owner,
      activeThread: { ...s.activeThread, threadId: owner, projection: makeProjection(owner) },
      shell: { ...s.shell, threadsById: { [owner]: makeThreadShell(owner) } },
      subagentTelemetryByKey: { a, b, c },
    }));
  const scope = () =>
    container.querySelector<HTMLElement>("[data-compare-max-columns]")?.dataset.councilScopeKey;
  it("holds the first task on a reused child while comparing or pinning", async () => {
    seed();
    get().togglePinForCompare(owner, "shared-child");
    get().togglePinForCompare(owner, "task-b");
    get().openCompareWithKeys(owner, ["shared-child", "task-b"]);
    await act(async () =>
      root.render(<CouncilCompare threadId={owner} defaultViewMode="columns" />),
    );
    const before = scope();
    expect(before).toBe("seats:thread-1:task-a|task-b");
    act(() =>
      useCockpitStore.setState({
        subagentTelemetryByKey: { a, b, c, second: telemetry("later", "shared-child", "wave-c") },
      }),
    );
    expect(scope()).toBe(before);
    expect(container.querySelector('[data-verdict-seat-key="task-a"]')).not.toBeNull();
    expect(container.querySelector('[data-verdict-seat-key="later"]')).toBeNull();
    expect(resolveCouncilSeatKeys(get(), owner)).toEqual(["task-a", "task-b"]);
    act(() => get().togglePinForCompare(owner, "task-a"));
    expect(get().pinnedCompareKeysByThreadId[owner]).toEqual(["task-b"]);
  });
  it("keeps the original missing task in the scope after a Triage detour", async () => {
    seed();
    get().openCompareWithKeys(owner, ["shared-child", "task-b", "task-c"]);
    await act(async () =>
      root.render(<CouncilCompare threadId={owner} defaultViewMode="columns" />),
    );
    const before = scope();
    expect(before).toBe("seats:thread-1:task-a|task-b|task-c");
    act(() => root.render(<div />));
    patchCouncilScopeMemory("wave:thread-1:wave-b", { viewMode: "matrix" });
    get().setActiveLens("triage");
    useCockpitStore.setState({ subagentTelemetryByKey: { b, c } });
    get().returnToInterruptedWork();
    await act(async () =>
      root.render(<CouncilCompare threadId={owner} defaultViewMode="columns" />),
    );
    expect(scope()).toBe(before);
    expect(container.querySelector("[data-compare-scope]")?.textContent).toContain("1 missing");
    expect(container.querySelectorAll("[data-verdict-seat-key]")).toHaveLength(2);
  });
  it("returns keyboard focus to the same finding action or named blocker", async () => {
    seed();
    const subagents = ["one", "two", "three"].map((id, i) =>
      makeSubagentRecord({
        id,
        threadId: owner,
        title: id,
        seatIndex: i,
        result: "## Verdict\nBLOCK\n## Blockers\n### Finding " + i + "\nMissing a named file.",
      }),
    );
    useCockpitStore.setState((s) => ({
      authStatus: "authenticated",
      subagentTelemetryByKey: {},
      activeThread: { ...s.activeThread, projection: makeProjection(owner, { subagents }) },
    }));
    get().openCompareWithKeys(owner, ["one", "two", "three"]);
    function Workspace() {
      useInterruptedFocus();
      const lens = useCockpitStore((s) => s.activeLens);
      return lens === "council" ? (
        <CouncilCompare threadId={owner} defaultViewMode="matrix" />
      ) : (
        <div>Other view</div>
      );
    }
    await act(async () => {
      root.render(<Workspace />);
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    for (const selector of [
      '[data-council-blocker-jump="two"]',
      '[data-matrix-cell="bucket:blockers::two"]',
    ]) {
      const action = container.querySelector<HTMLButtonElement>(selector);
      expect(action, selector).toBeTruthy();
      act(() => {
        action!.focus();
        action!.click();
      });
      act(() => get().setActiveLens("triage"));
      await act(async () => {
        get().returnToInterruptedWork();
      });
      expect(document.activeElement).toBe(container.querySelector(selector));
    }
  });
});
