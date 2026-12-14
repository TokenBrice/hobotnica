import type { Root } from "react-dom/client";
import { act, Profiler } from "react";
import { describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import {
  T0,
  makeClaudeProvider,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { SynapticTopbar } from "./SynapticTopbar.tsx";

describe("SynapticTopbar", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 2006 });

  function seedTopbarState() {
    useCockpitStore.setState({
      activeLens: "constellation",
      connectionState: "connected",
      globalNeedsYouCount: 2,
      providers: [
        makeClaudeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [{ kind: "session", id: "session", label: "5h", usedPercent: 30 }],
          },
        }),
        makeProvider({
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          usageLimits: {
            checkedAt: T0,
            windows: [{ kind: "session", id: "session", label: "5h", usedPercent: 45 }],
          },
        }),
      ],
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: {
          "proj-1": makeProject({ id: "proj-1", title: "Hobotnica" }),
        },
        threadsById: {
          "thread-1": makeThreadShell("thread-1", {
            projectId: "proj-1",
            title: "Nightrunner topbar cleanup",
          }),
        },
      },
      activeThreadId: "thread-1",
    });
  }

  it("omits search and quota chrome and ignores provider quota updates", () => {
    seedTopbarState();
    let commits = 0;

    act(() => {
      root.render(
        <Profiler
          id="topbar"
          onRender={() => {
            commits += 1;
          }}
        >
          <SynapticTopbar />
        </Profiler>,
      );
    });

    const topbar = container.querySelector<HTMLElement>('[data-slot="synaptic-topbar"]')!;
    expect(topbar.querySelector('[data-slot="synaptic-quota-chips"]')).toBeNull();
    expect(topbar.querySelector("[data-quota-chip]")).toBeNull();
    expect(topbar.querySelector('button[aria-label^="Search fleet"]')).toBeNull();
    expect(topbar.textContent).not.toContain("Ctrl+E");
    expect(topbar.textContent).not.toContain("70%");
    expect(topbar.textContent).not.toContain("55%");

    const commitsAfterMount = commits;
    act(() => {
      useCockpitStore.setState({
        providers: [
          makeClaudeProvider({
            usageLimits: {
              checkedAt: T0,
              windows: [{ kind: "session", id: "session", label: "5h", usedPercent: 95 }],
            },
          }),
        ],
      });
    });
    expect(commits).toBe(commitsAfterMount);

    const runtimeTrigger = topbar.querySelector<HTMLButtonElement>(
      '[data-slot="synaptic-runtime-trigger"]',
    )!;
    // Nominal connected loopback hides inline host text while keeping the LED, aria-label, and popover host.
    expect(runtimeTrigger.querySelector(".syn-topbar-led")).not.toBeNull();
    expect(runtimeTrigger.textContent?.trim()).toBe("");
    expect(runtimeTrigger.getAttribute("aria-label")).toContain(":");
    expect(runtimeTrigger.getAttribute("title")).toContain(":");
    act(() => runtimeTrigger.click());
    const popover = topbar.querySelector('[data-slot="synaptic-runtime-popover"]')!;
    expect(popover.textContent).toContain("LOCAL RUNTIME");
    expect(popover.textContent).toContain("connected");
    expect(popover.querySelector(".syn-runtime-host")?.textContent).toContain(":");
    expect(popover.querySelector('[data-slot="quota-micro-bars"]')).toBeNull();
    expect(popover.textContent).not.toContain("5%");
    expect(popover.textContent).not.toContain("Claude");

    // Outside click dismisses the runtime popover.
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(topbar.querySelector('[data-slot="synaptic-runtime-popover"]')).toBeNull();

    // Reopening exposes degraded state, auto-shows inline host text, and links to Neural Grid.
    act(() => {
      useCockpitStore.setState({ connectionState: "reconnecting" });
      runtimeTrigger.click();
    });
    expect(runtimeTrigger.textContent).toContain(":");
    const reopened = topbar.querySelector('[data-slot="synaptic-runtime-popover"]')!;
    expect(reopened.textContent).toContain("reconnecting");
    const gridLink = Array.from(reopened.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Open Neural Grid"),
    );
    expect(gridLink).toBeDefined();
    act(() => gridLink!.click());
    expect(useCockpitStore.getState().activeLens).toBe("grid");
    expect(useCockpitStore.getState().runtimePopoverOpen).toBe(false);
  });

  it("renders the 4-lens topbar switcher when unfused, compacts cleanly, hides when fused, and shows non-loopback host inline", async () => {
    seedTopbarState();

    act(() => {
      root.render(<SynapticTopbar compact={false} />);
    });

    const switcher = container.querySelector<HTMLElement>('[data-slot="synaptic-lens-switcher"]')!;
    expect(switcher).not.toBeNull();
    const tabs = Array.from(switcher.querySelectorAll<HTMLButtonElement>("[data-lens-tab]"));
    expect(tabs.map((tab) => tab.dataset.lensTab)).toEqual([
      "constellation",
      "synapse",
      "council",
      "grid",
    ]);
    expect(switcher.querySelector('[data-lens-tab="triage"]')).toBeNull();
    expect(tabs[0]?.getAttribute("aria-current")).toBe("page");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "1Constellation",
      "2Synapse",
      "3Council",
      "5Grid",
    ]);

    act(() => tabs[2]!.click());
    expect(useCockpitStore.getState().activeLens).toBe("council");
    expect(tabs[2]?.getAttribute("aria-current")).toBe("page");
    expect(tabs[0]?.getAttribute("aria-current")).toBeNull();

    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(tabs.map((tab) => tab.textContent)).toEqual([
        "1Сазвежђе",
        "2Синапса",
        "3Веће",
        "5Мрежа",
      ]);
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }

    // Compact unfused topbar folds labels into numbered pills while preserving accessible names.
    act(() => {
      root.render(<SynapticTopbar compact={true} fusedStream={false} />);
    });
    const compactTabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-slot="synaptic-lens-switcher"] [data-lens-tab]',
      ),
    );
    expect(compactTabs.map((tab) => tab.textContent)).toEqual(["1", "2", "3", "5"]);
    expect(compactTabs[1]?.getAttribute("aria-label")).toBe("Synapse (Ctrl+2)");

    // Fused stream topbar omits the lens switcher so StreamHeader owns the full horizontal slot.
    act(() => {
      root.render(<SynapticTopbar compact={false} fusedStream={true} />);
    });
    expect(container.querySelector('[data-slot="synaptic-lens-switcher"]')).toBeNull();

    // Non-loopback hosts and DNS lookalikes starting with "127." stay visible inline when connected.
    const originalLocation = window.location;
    try {
      for (const nonLoopbackHost of [
        "devbox.tailnet:3873",
        "127.dev.example:3873",
        "127.0.0.1.nip.io:3873",
      ]) {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: { ...originalLocation, host: nonLoopbackHost },
        });
        act(() => {
          useCockpitStore.setState({ connectionState: "connected" });
          root.render(<SynapticTopbar key={nonLoopbackHost} compact={false} fusedStream={false} />);
        });
        expect(
          container.querySelector('[data-slot="synaptic-runtime-trigger"]')?.textContent,
        ).toContain(nonLoopbackHost);
      }

      // True IPv6 and 127/8 loopback hosts stay quiet when connected.
      for (const loopbackHost of ["127.0.0.1:3873", "[::1]:3873", "localhost:3873"]) {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: { ...originalLocation, host: loopbackHost },
        });
        act(() => {
          useCockpitStore.setState({ connectionState: "connected" });
          root.render(<SynapticTopbar key={loopbackHost} compact={false} fusedStream={false} />);
        });
        expect(
          container.querySelector('[data-slot="synaptic-runtime-trigger"]')?.textContent?.trim(),
        ).toBe("");
      }
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("preserves attention navigation, responsive identity, fused slot, and live Serbian Cyrillic status line", async () => {
    seedTopbarState();
    let slotEl: HTMLDivElement | null = null;

    act(() => {
      root.render(<SynapticTopbar compact={false} />);
    });

    const lens = container.querySelector('[data-slot="synaptic-topbar-lens"]')!;
    expect(lens.textContent).toBe("CONSTELLATION // ORCHESTRATORS 1 · ACTIVE AGENTS 0");
    expect(lens.querySelector(".syn-topbar-lens-name")?.textContent).toBe("CONSTELLATION");
    expect(lens.querySelector(".syn-topbar-lens-detail")?.textContent).toBe(
      "ORCHESTRATORS 1 · ACTIVE AGENTS 0",
    );

    const needsYou = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open Attention Triage (2 pending)"]',
    )!;
    expect(needsYou.textContent).toContain("2 NEEDS YOU");
    act(() => needsYou.click());
    expect(useCockpitStore.getState().activeLens).toBe("triage");

    const brand = container.querySelector<HTMLButtonElement>("button.cockpit-brand-wordmark")!;
    act(() => brand.click());
    expect(useCockpitStore.getState().activeLens).toBe("constellation");

    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(lens.textContent).toContain("САЗВЕЖЂЕ // ");
      expect(lens.querySelector(".syn-topbar-lens-name")?.textContent).toBe("САЗВЕЖЂЕ");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }

    // Compact fused mode drops the brand wordmark and inline host to hand horizontal room to the stream slot.
    act(() => {
      root.render(
        <SynapticTopbar
          compact={true}
          fusedStream={true}
          streamSlotRef={(el) => {
            slotEl = el;
          }}
        />,
      );
    });
    expect(slotEl).not.toBeNull();
    expect(container.querySelector("button.cockpit-brand-wordmark")).toBeNull();
    expect(
      container.querySelector('[data-slot="synaptic-runtime-trigger"]')?.textContent?.trim(),
    ).toBe("");
    expect(
      container
        .querySelector('button[aria-label="Open Attention Triage (2 pending)"]')
        ?.textContent?.trim(),
    ).toBe("2");

    // Zero pending attention hides the alert chip completely.
    act(() => {
      useCockpitStore.setState({ globalNeedsYouCount: 0 });
    });
    expect(container.querySelector('button[aria-label^="Open Attention Triage"]')).toBeNull();
  });

  it("excludes paused seats and archived projects from Constellation counts while including active unowned seats", () => {
    seedTopbarState();
    useCockpitStore.setState((state) => ({
      selectedProjectFilterId: "proj-1",
      shell: {
        ...state.shell,
        projectsById: {
          ...state.shell.projectsById,
          "proj-archived": makeProject({
            id: "proj-archived",
            title: "Archived repo",
            archivedAt: T0,
          }),
        },
        threadsById: {
          ...state.shell.threadsById,
          "thread-archived": makeThreadShell("thread-archived", {
            projectId: "proj-archived",
            title: "Old archived thread",
            status: "running",
          }),
        },
      },
      subagentTelemetryByKey: {
        "seat-active": makeTelemetryEntry({
          key: "seat-active",
          owningThreadId: "thread-1",
          subagentId: "seat-active",
          phase: "tool_running",
        }),
        "seat-paused": makeTelemetryEntry({
          key: "seat-paused",
          owningThreadId: "thread-1",
          subagentId: "seat-paused",
          phase: "thinking",
          workState: "paused",
          pause: {
            reason: "turn_limit",
            sourceRunId: "run-paused-1",
            requiredNativeSessionId: null,
            canContinueInSession: true,
            partialSummary: null,
            remainingContinuations: 1,
          },
        }),
        "seat-archived": makeTelemetryEntry({
          key: "seat-archived",
          owningThreadId: "thread-archived",
          subagentId: "seat-archived",
          phase: "tool_running",
        }),
        "seat-orphan-active": makeTelemetryEntry({
          key: "seat-orphan-active",
          owningThreadId: "unloaded-owner",
          subagentId: "seat-orphan-active",
          phase: "tool_running",
        }),
        "seat-orphan-paused": makeTelemetryEntry({
          key: "seat-orphan-paused",
          owningThreadId: "unloaded-owner-2",
          subagentId: "seat-orphan-paused",
          phase: "thinking",
          workState: "paused",
          pause: {
            reason: "turn_limit",
            sourceRunId: "run-paused-2",
            requiredNativeSessionId: null,
            canContinueInSession: true,
            partialSummary: null,
            remainingContinuations: 1,
          },
        }),
      },
    }));

    act(() => {
      root.render(<SynapticTopbar compact={false} />);
    });

    const lens = container.querySelector('[data-slot="synaptic-topbar-lens"]')!;
    // 1 active orchestrator (archived excluded); 2 active agents (seat-active + seat-orphan-active; paused & archived excluded).
    expect(lens.querySelector(".syn-topbar-lens-detail")?.textContent).toBe(
      "ORCHESTRATORS 1 · ACTIVE AGENTS 2",
    );

    // Changing selectedProjectFilterId does not alter the fleet-wide Constellation header counts.
    act(() => {
      useCockpitStore.setState({ selectedProjectFilterId: "proj-archived" });
    });
    expect(lens.querySelector(".syn-topbar-lens-detail")?.textContent).toBe(
      "ORCHESTRATORS 1 · ACTIVE AGENTS 2",
    );
  });
});
