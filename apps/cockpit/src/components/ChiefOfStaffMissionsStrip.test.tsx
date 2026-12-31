import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";
import { act, Profiler, useRef, useState } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { makeProject, makeThreadShell, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { ChiefOfStaffMissionsStrip } from "./ChiefOfStaffMissionsStrip.tsx";

const CHIEF = "chief";
const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T11:00:00.000Z";

type Mission = Partial<WireOrchestrationV2ThreadShell>;

/** An active watch the Chief of Staff holds on a thread. */
const watch = (targetThreadId: string, wakeGroup?: string) => ({
  watchId: `watch:${targetThreadId}:${wakeGroup ?? ""}`,
  targetThreadId,
  ...(wakeGroup === undefined ? {} : { wakeGroup }),
});

function pending(kind: "command" | "user_input"): Mission {
  return {
    status: "running",
    pendingRuntimeRequest: { id: `request-${kind}`, kind, createdAt: T0 },
  };
}

function Harness({ scope = "project" }: { readonly scope?: "global" | "project" }) {
  const [expanded, setExpanded] = useState(false);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const toggle = () => setExpanded((open) => !open);
  return (
    <>
      <button ref={pillRef} type="button" data-pill="" onClick={toggle} />
      <ChiefOfStaffMissionsStrip
        threadId={CHIEF}
        scope={scope}
        expanded={expanded}
        onToggle={toggle}
        pillRef={pillRef}
      />
    </>
  );
}

describe("ChiefOfStaffMissionsStrip", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));
  afterEach(async () => act(async () => setLanguage("en")));

  /** Seeds launched missions, plus `others`: threads this Chief of Staff did not launch. */
  function seed(
    missions: Readonly<Record<string, Mission>>,
    chief: Mission = {},
    others: Readonly<Record<string, Mission>> = {},
  ) {
    const actions = {
      selectThread: vi.fn(),
      openThreadBeside: vi.fn(),
      jumpToAttention: vi.fn(),
    };
    useCockpitStore.setState({
      ...actions,
      shell: {
        ...createInitialShellState(),
        projectsById: {
          home: makeProject({ id: "home", title: "Home" }),
          pharos: makeProject({ id: "pharos", title: "Pharos" }),
        },
        threadsById: Object.fromEntries([
          [
            CHIEF,
            makeThreadShell(CHIEF, { projectId: "home", chiefOfStaffScope: "project", ...chief }),
          ],
          ...Object.entries(others).map(([id, thread]) => [
            id,
            makeThreadShell(id, { title: `Thread ${id}`, projectId: "home", ...thread }),
          ]),
          ...Object.entries(missions).map(([id, mission]) => [
            id,
            makeThreadShell(id, {
              title: `Mission ${id}`,
              projectId: "home",
              launchedByThreadId: CHIEF,
              ...mission,
            }),
          ]),
        ]),
      },
    });
    return actions;
  }

  const strip = () => container.querySelector<HTMLElement>("[data-cos-missions-strip]");
  const toggle = () => container.querySelector<HTMLButtonElement>("[data-missions-toggle]")!;
  const pill = () => container.querySelector<HTMLButtonElement>("[data-pill]")!;
  const row = (id: string) => container.querySelector<HTMLElement>(`[data-mission="${id}"]`)!;
  const escape = (target: Element, init: KeyboardEventInit = {}) =>
    act(
      () =>
        void target.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }),
        ),
    );

  it("stays out of the layout until a mission is active or the pill opens it", () => {
    seed({});
    act(() => root.render(<Harness />));
    act(() => pill().click());
    expect(strip()).toBeNull();
    act(() => pill().click());

    act(() => void seed({ quiet: {}, old: { settledOverride: "settled" } }));
    expect(strip()).toBeNull();
    act(() => pill().click());
    expect(Array.from(container.querySelectorAll("li"), (item) => item.dataset.mission)).toEqual([
      "quiet",
      "old",
    ]);

    act(() => pill().click());
    act(() => void seed({ quiet: {}, busy: { status: "running" } }));
    expect(strip()?.dataset.expanded).toBe("false");
    expect(strip()?.dataset.tone).toBe("live");
  });

  it("summarizes the counts and previews the most urgent mission", () => {
    seed({
      live: { status: "running" },
      agents: { activeSubagentCount: 2 },
      failed: { status: "failed" },
      stuck: pending("command"),
    });
    act(() => root.render(<Harness />));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(
      Array.from(container.querySelectorAll("[data-count]"), (count) => count.textContent),
    ).toEqual(["2 LIVE", "1 BLOCKED", "1 FAILED"]);
    expect(container.querySelector("[data-missions-lead]")?.textContent).toBe("Mission stuck");
    expect(strip()?.dataset.tone).toBe("blocked");
    expect(container.querySelector("ol")).toBeNull();
  });

  it("orders the roster by urgency and labels each state", () => {
    seed({
      settled: { status: "failed", settledOverride: "settled" },
      idle: {},
      done: { latestRunCompletedAt: T1, lastVisitedAt: T0 },
      older: { status: "running", createdAt: T0 },
      newer: { status: "running", createdAt: T1, activeSubagentCount: 3 },
      limited: { status: "failed", lastErrorClass: "usage_limit" },
      failed: { status: "failed" },
      approval: { ...pending("command"), createdAt: T1 },
      question: { ...pending("user_input"), createdAt: T0 },
    });
    act(() => root.render(<Harness />));
    act(() => toggle().click());

    const list = container.querySelector("ol")!;
    expect(toggle().getAttribute("aria-controls")).toBe(list.id);
    const states = Array.from(list.querySelectorAll("li"), (item) => [
      item.dataset.mission,
      item.querySelector("[data-mission-state]")?.textContent,
    ]);
    expect(states.slice(0, 6)).toEqual([
      ["approval", "Approval"],
      ["question", "Input"],
      ["failed", "Failed"],
      ["limited", "Limited"],
      ["newer", "Working"],
      ["older", "Working"],
    ]);
    expect(states.slice(6, 8).toSorted()).toEqual([
      ["done", "Done"],
      ["idle", "Idle"],
    ]);
    expect(states[8]).toEqual(["settled", "Settled"]);

    expect(row("newer").querySelector("[data-mission-agents]")?.textContent).toBe("Agents 3");
    expect(row("older").querySelector("[data-mission-agents]")).toBeNull();
    // A later visit in this window clears the unseen result before the shell row catches up.
    act(() => useCockpitStore.setState({ lastVisitedAtByThreadId: { done: T1 } }));
    expect(row("done").dataset.state).toBe("idle");
  });

  it("does not render again when an unrelated thread changes", () => {
    seed({ live: { status: "running" } });
    let renders = 0;
    act(() =>
      root.render(
        <Profiler id="strip" onRender={() => (renders += 1)}>
          <Harness />
        </Profiler>,
      ),
    );
    const before = renders;
    const put = (id: string, thread: Mission) =>
      act(() =>
        useCockpitStore.setState(({ shell }) => ({
          shell: {
            ...shell,
            threadsById: { ...shell.threadsById, [id]: makeThreadShell(id, thread) },
          },
        })),
      );
    put("elsewhere", { status: "running" });
    expect(renders).toBe(before);
    put("live", { launchedByThreadId: CHIEF, status: "failed" });
    expect(renders).toBeGreaterThan(before);
  });

  it("opens a mission here, or beside this thread", () => {
    const { selectThread, openThreadBeside } = seed({ live: { status: "running" } });
    act(() => root.render(<Harness />));
    act(() => toggle().click());
    const open = row("live").querySelector<HTMLButtonElement>("[data-mission-open]")!;
    act(() => open.click());
    expect(selectThread.mock.calls).toEqual([["live"]]);
    act(() => void open.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
    act(() => row("live").querySelector<HTMLButtonElement>("[data-mission-beside]")!.click());
    expect(openThreadBeside.mock.calls).toEqual([["live"], ["live"]]);
    expect(selectThread).toHaveBeenCalledOnce();
  });

  it("jumps from Review to the request that blocks a mission or its subagent", () => {
    const { jumpToAttention } = seed({
      own: pending("command"),
      parent: { status: "running" },
      child: {
        ...pending("user_input"),
        pendingOperatorActions: [
          { kind: "approval", id: "child-approval", summary: "Run tests", createdAt: T1 },
        ],
        lineage: {
          parentThreadId: "parent",
          relationshipToParent: "subagent",
          rootThreadId: "parent",
        },
      },
      live: { status: "running" },
    });
    act(() => root.render(<Harness />));
    act(() => toggle().click());
    const review = (id: string) =>
      row(id).querySelector<HTMLButtonElement>("[data-mission-review]");
    expect(review("live")).toBeNull();
    act(() => review("own")!.click());
    act(() => review("parent")!.click());
    expect(jumpToAttention.mock.calls).toEqual([
      ["own", expect.objectContaining({ requestId: "request-command" })],
      ["parent", expect.objectContaining({ requestId: "child-approval", childKey: "child" })],
    ]);
  });

  it("names the project of a mission that runs outside the global Chief of Staff's own", () => {
    seed({
      near: { status: "running" },
      far: { status: "running", projectId: "pharos" },
    });
    act(() => root.render(<Harness scope="global" />));
    act(() => toggle().click());
    expect(strip()?.getAttribute("aria-label")).toBe("Global Missions");
    expect(row("far").querySelector("[data-mission-project]")?.textContent).toBe("Pharos");
    expect(row("near").querySelector("[data-mission-project]")).toBeNull();
  });

  it("closes on Escape and returns focus to a control that remains", () => {
    seed({ live: { status: "running" } });
    act(() => root.render(<Harness />));
    act(() => toggle().click());
    const open = () => row("live").querySelector<HTMLButtonElement>("[data-mission-open]")!;
    open().focus();
    escape(open(), { shiftKey: true });
    expect(strip()?.dataset.expanded).toBe("true");
    escape(open());
    expect(strip()?.dataset.expanded).toBe("false");
    expect(document.activeElement).toBe(toggle());

    // With every mission quiet the strip leaves, so focus goes back to the header pill.
    act(() => void seed({ live: {} }));
    act(() => pill().click());
    open().focus();
    escape(open());
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(pill());

    act(() => pill().click());
    toggle().focus();
    act(() => toggle().click());
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(pill());
  });

  it("shows for a lone quota-limited mission and keeps its own badge", () => {
    seed({ limited: { status: "failed", lastErrorClass: "usage_limit" } });
    act(() => root.render(<Harness />));
    expect(strip()?.dataset.tone).toBe("failed");
    expect(container.querySelector("[data-count]")?.textContent).toBe("1 FAILED");
    act(() => toggle().click());
    expect(row("limited").dataset.state).toBe("limited");
    expect(row("limited").querySelector("[data-mission-state]")?.textContent).toBe("Limited");
  });

  const rowIds = (scope: ParentNode = container) =>
    Array.from(scope.querySelectorAll<HTMLElement>("[data-mission]"), (el) => el.dataset.mission);

  it("shows for a quiet watched mission and sets it apart from ones launched earlier", () => {
    const missions: Record<string, Mission> = {
      "quiet-new": { createdAt: T1 },
      "watched-idle": { createdAt: T0 },
      "watched-old": { settledOverride: "settled" },
      old: { settledOverride: "settled" },
    };
    seed(missions, { activeThreadWatches: [watch("watched-idle"), watch("watched-old")] });
    act(() => root.render(<Harness />));
    expect(container.querySelector(".cos-missions-counts")?.textContent).toBe("2 WATCHING");
    expect(container.querySelector("[data-missions-lead]")?.textContent).toBe(
      "Mission watched-idle",
    );
    act(() => toggle().click());
    expect(rowIds()).toEqual(["watched-idle", "watched-old", "quiet-new", "old"]);
    expect(
      rowIds().map((id) => [
        row(id!).dataset.watched ?? null,
        row(id!).dataset.quiet ?? null,
        row(id!).querySelector("[data-mission-watch]")?.textContent ?? null,
      ]),
    ).toEqual([
      ["true", null, "Watching"],
      ["true", null, "Watching"],
      [null, "true", null],
      [null, "true", null],
    ]);

    // Once the watches end, nothing holds the strip open but its own toggle.
    act(() => toggle().click());
    act(() => void seed(missions));
    expect(strip()).toBeNull();
  });

  it("keeps urgency first and leads each level with the watched mission", () => {
    seed(
      {
        "live-new": { status: "running", createdAt: T1 },
        "live-watched": { status: "running", createdAt: T0 },
        failed: { status: "failed" },
        blocked: pending("command"),
        "idle-watched": {},
        idle: {},
      },
      { activeThreadWatches: [watch("idle-watched"), watch("live-watched")] },
    );
    act(() => root.render(<Harness />));
    // A busy watched mission counts once, under what it is doing.
    expect(
      Array.from(container.querySelectorAll("[data-count]"), (count) => count.textContent),
    ).toEqual(["2 LIVE", "1 BLOCKED", "1 FAILED", "1 WATCHING"]);
    act(() => toggle().click());
    expect(rowIds()).toEqual([
      "blocked",
      "failed",
      "live-watched",
      "live-new",
      "idle-watched",
      "idle",
    ]);
  });

  it("gathers watched missions under their wake group with its progress", () => {
    const missions: Record<string, Mission> = {
      one: { latestRunCompletedAt: T1, lastVisitedAt: T0 },
      two: { status: "running", createdAt: T1 },
      three: { status: "running", createdAt: T0 },
      solo: { status: "running", createdAt: T0 },
      earlier: {},
    };
    const activeThreadWatches = [
      watch("one", "phase-1"),
      watch("two", "phase-1"),
      watch("three", "phase-1"),
      watch("three", "nightly"),
      watch("solo"),
    ];
    seed(missions, { activeThreadWatches });
    act(() => root.render(<Harness />));
    act(() => toggle().click());

    const group = (name: string) =>
      container.querySelector<HTMLElement>(`[data-wake-group="${name}"]`)!;
    const heading = (name: string) =>
      Array.from(group(name).firstElementChild!.children, (cell) => cell.textContent);
    expect(heading("phase-1")).toEqual(["phase-1", "1/3 settled"]);
    expect(rowIds(group("phase-1"))).toEqual(["two", "three", "one"]);
    expect(group("phase-1").querySelector("ol")?.getAttribute("aria-label")).toBe(
      'Wake group "phase-1"',
    );
    // Each group waits for all of its members, so a shared one stands in both.
    expect(heading("nightly")).toEqual(["nightly", "0/1 settled"]);
    expect(rowIds(group("nightly"))).toEqual(["three"]);
    const topLevel = () =>
      Array.from(
        container.querySelector("ol")!.children,
        (el) => (el as HTMLElement).dataset.wakeGroup ?? (el as HTMLElement).dataset.mission,
      );
    expect(topLevel()).toEqual(["phase-1", "solo", "nightly", "earlier"]);

    // A failed run has settled; a blocked one has not, and moves its group to the top.
    act(
      () =>
        void seed(
          { ...missions, one: { status: "failed" }, three: pending("command") },
          { activeThreadWatches: activeThreadWatches.toReversed() },
        ),
    );
    expect(heading("phase-1")).toEqual(["phase-1", "1/3 settled", "1 blocked", "1 failed"]);
    expect(rowIds(group("phase-1"))).toEqual(["three", "one", "two"]);
    expect(topLevel()).toEqual(["nightly", "phase-1", "solo", "earlier"]);
  });

  it("holds a wake group open while a watched Chief of Staff still watches its own worker", () => {
    const show = (projectChief: Mission) =>
      act(
        () =>
          void seed(
            {},
            {
              chiefOfStaffScope: "global",
              activeThreadWatches: [watch("pharos-chief", "phase-1")],
            },
            {
              "pharos-chief": {
                chiefOfStaffScope: "project",
                projectId: "pharos",
                latestRunCompletedAt: T1,
                lastVisitedAt: T0,
                ...projectChief,
              },
              worker: {
                projectId: "pharos",
                status: "running",
                launchedByThreadId: "pharos-chief",
              },
            },
          ),
      );
    const readout = () => [
      container.querySelector(".cos-missions-counts")?.textContent,
      row("pharos-chief").querySelector("[data-mission-state]")?.textContent,
      ...Array.from(
        container.querySelectorAll('[data-wake-group="phase-1"] [data-wake-count]'),
        (count) => count.textContent,
      ),
    ];
    const activeThreadWatches = [watch("worker")];
    show({ activeThreadWatches });
    act(() => root.render(<Harness scope="global" />));
    act(() => toggle().click());
    expect(readout()).toEqual(["1 LIVE", "Waiting", "0/1 settled"]);

    // The server holds the wake for a failed run's watches too.
    show({ status: "failed", activeThreadWatches });
    expect(readout()).toEqual(["1 FAILED", "Failed", "0/1 settled", "1 failed"]);

    show({});
    expect(readout()).toEqual(["1 WATCHING", "Done", "1/1 settled"]);
  });

  it("lists a watched Project Chief of Staff the global one never launched", () => {
    seed(
      {},
      {
        chiefOfStaffScope: "global",
        activeThreadWatches: ["pharos-chief", "gone", "missing", CHIEF].map((id) => watch(id)),
      },
      {
        "pharos-chief": { chiefOfStaffScope: "project", projectId: "pharos", status: "running" },
        gone: { status: "running", archivedAt: T1 },
        unwatched: { status: "running" },
      },
    );
    act(() => root.render(<Harness scope="global" />));
    expect(container.querySelector(".cos-missions-counts")?.textContent).toBe("1 LIVE");
    act(() => toggle().click());
    expect(rowIds()).toEqual(["pharos-chief"]);
    const mission = row("pharos-chief");
    expect(mission.querySelector("[data-mission-chief]")?.textContent).toBe("CoS");
    expect(mission.querySelector("[data-mission-project]")?.textContent).toBe("Pharos");
    const cue = mission.querySelector<HTMLElement>("[data-mission-watch]")!;
    expect(cue.dataset.missionWatch).toBe("external");
    expect(cue.getAttribute("aria-label")).toBe(
      "Watching a thread this Chief of Staff did not launch",
    );

    // The sidebar hides an archived project's threads, so its missions leave here too.
    act(() =>
      useCockpitStore.setState(({ shell }) => ({
        shell: {
          ...shell,
          projectsById: {
            ...shell.projectsById,
            pharos: { ...shell.projectsById.pharos!, archivedAt: T1 },
          },
        },
      })),
    );
    expect(strip()).toBeNull();
  });

  it("translates its labels but not mission titles", async () => {
    seed({ live: { status: "running" }, stuck: pending("command") });
    act(() => root.render(<Harness />));
    act(() => toggle().click());
    await act(async () => setLanguage("sr-Cyrl"));
    expect(strip()?.getAttribute("aria-label")).toBe("Мисије");
    expect(
      Array.from(container.querySelectorAll("[data-count]"), (count) => count.textContent),
    ).toEqual(["1 АКТИВНА", "1 БЛОКИРАНА"]);
    expect(row("stuck").textContent).toContain("Mission stuck");
    expect(row("stuck").querySelector("[data-mission-review]")?.textContent).toBe("Прегледај");

    act(
      () =>
        void seed(
          { quiet: {}, stuck: pending("command") },
          { activeThreadWatches: [watch("quiet"), watch("stuck", "phase-1")] },
        ),
    );
    expect(container.querySelector('[data-count="watching"]')?.textContent).toBe("1 ПРАЋЕНА");
    expect(row("quiet").querySelector("[data-mission-watch]")?.textContent).toBe("Праћено");
    const heading = container.querySelector('[data-wake-group="phase-1"]')!.firstElementChild!;
    expect(Array.from(heading.children, (cell) => cell.textContent)).toEqual([
      "phase-1",
      "окончано 0/1",
      "1 блокирана",
    ]);
  });
});
