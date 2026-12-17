import type { Root } from "react-dom/client";
import { act, Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { getT, setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import {
  T0,
  T0_MS,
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

  it("omits the center lens switcher across unfused, compact, and fused modes while showing non-loopback host inline", () => {
    seedTopbarState();

    act(() => {
      root.render(<SynapticTopbar compact={false} />);
    });
    expect(container.querySelector('[data-slot="synaptic-lens-switcher"]')).toBeNull();
    expect(container.querySelector("[data-lens-tab]")).toBeNull();

    // Toggling pending attention never mounts or shifts a center lens switcher.
    act(() => {
      useCockpitStore.setState({ globalNeedsYouCount: 0 });
    });
    expect(container.querySelector('[data-slot="synaptic-lens-switcher"]')).toBeNull();

    act(() => {
      root.render(<SynapticTopbar compact={true} fusedStream={false} />);
    });
    expect(container.querySelector('[data-slot="synaptic-lens-switcher"]')).toBeNull();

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

  it("ignores individual Codex credits, expired limits and unrelated models on an active plan", () => {
    seedTopbarState();
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    try {
      const full = { kind: "session" as const, id: "primary", label: "5h", usedPercent: 100 };
      useCockpitStore.setState({
        hudIntensity: "overdrive",
        providers: [
          makeProvider({
            usageLimits: {
              checkedAt: T0,
              windows: [
                { ...full, usedPercent: 25 },
                { ...full, id: "individual" },
                { ...full, id: "expired", resetsAt: T0 },
                { ...full, id: "other", modelIds: ["other-model"] },
              ],
            },
          }),
        ],
        subagentTelemetryByKey: {
          s: makeTelemetryEntry({
            key: "s",
            subagentId: "s",
            owningThreadId: "thread-1",
            phase: "tool_running",
            providerInstanceId: "codex",
            providerDriver: "codex",
            model: "active-model",
          }),
        },
      });
      act(() => root.render(<SynapticTopbar />));
      const bar = container.querySelector('[data-slot="synaptic-topbar"]')!;
      expect(bar.hasAttribute("data-overdrive-fault")).toBe(false);
      act(() =>
        useCockpitStore.setState({
          providers: [
            makeProvider({
              usageLimits: {
                checkedAt: T0,
                windows: [
                  {
                    ...full,
                    modelIds: ["active-model"],
                    resetsAt: new Date(T0_MS + 1000).toISOString(),
                  },
                ],
              },
            }),
          ],
        }),
      );
      expect(bar.hasAttribute("data-overdrive-fault")).toBe(true);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(bar.hasAttribute("data-overdrive-fault")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires finite Overdrive WAAPI impulses on real fleet transitions and flags only genuine faults (never full-access)", () => {
    seedTopbarState();
    const fakeAnim = {
      cancel: vi.fn(),
      finished: Promise.resolve(),
    } as unknown as Animation;

    act(() => {
      root.render(<SynapticTopbar compact={false} />);
    });

    const topbar = container.querySelector<HTMLElement>('[data-slot="synaptic-topbar"]')!;
    const rail = topbar.querySelector<HTMLElement>("[data-overdrive-impulse-rail]")!;
    expect(rail).not.toBeNull();
    const animate = vi.fn<HTMLElement["animate"]>().mockReturnValue(fakeAnim);
    rail.animate = animate;

    // Stealth and Tactical never fire WAAPI impulses or set Overdrive fault state.
    document.documentElement.dataset.hud = "stealth";
    act(() => {
      useCockpitStore.setState({
        hudIntensity: "stealth",
        subagentTelemetryByKey: {
          "seat-1": makeTelemetryEntry({
            key: "seat-1",
            owningThreadId: "thread-1",
            subagentId: "seat-1",
            phase: "failed",
          }),
        },
      });
    });
    expect(animate).not.toHaveBeenCalled();
    expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();

    // Enter Overdrive with full-access thread/settings: zero fault state and no spurious mount impulse.
    document.documentElement.dataset.hud = "overdrive";
    try {
      act(() => {
        useCockpitStore.setState((state) => ({
          hudIntensity: "overdrive",
          settings: { defaultRuntimeMode: "full-access" } as never,
          shell: {
            ...state.shell,
            threadsById: {
              "thread-1": makeThreadShell("thread-1", {
                projectId: "proj-1",
                title: "Full-access thread",
                runtimeMode: "full-access",
              }),
            },
          },
          subagentTelemetryByKey: {},
        }));
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();
      expect(animate).not.toHaveBeenCalled();

      // New active subagent wave fan-out -> cyan impulse.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-1": makeTelemetryEntry({
              key: "seat-1",
              owningThreadId: "thread-1",
              subagentId: "seat-1",
              phase: "tool_running",
            }),
          },
        });
      });
      expect(animate).toHaveBeenCalledTimes(1);
      expect(rail.dataset.impulseTone).toBe("cyan");
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();

      // Seat settlement -> success impulse.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-1": makeTelemetryEntry({
              key: "seat-1",
              owningThreadId: "thread-1",
              subagentId: "seat-1",
              phase: "completed",
              completedAtMs: 2_000,
            }),
          },
        });
      });
      expect(animate).toHaveBeenCalledTimes(2);
      expect(rail.dataset.impulseTone).toBe("success");
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();

      // Genuine fault: shared-edit collision -> fault impulse + data-overdrive-fault="true".
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-a": makeTelemetryEntry({
              key: "seat-a",
              owningThreadId: "thread-1",
              subagentId: "seat-a",
              phase: "tool_running",
              cwd: "/repo",
              workingSet: [{ path: "src/app.ts", op: "edit", at: 1_000, source: "push" }],
            }),
            "seat-b": makeTelemetryEntry({
              key: "seat-b",
              owningThreadId: "thread-1",
              subagentId: "seat-b",
              phase: "tool_running",
              cwd: "/repo",
              workingSet: [{ path: "./src/app.ts", op: "write", at: 1_100, source: "push" }],
            }),
          },
        });
      });
      expect(animate).toHaveBeenCalledTimes(3);
      expect(rail.dataset.impulseTone).toBe("fault");
      expect(topbar.getAttribute("data-overdrive-fault")).toBe("true");

      // Clearing seats clears fault; exhausted quota without active load stays nominal.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {},
          providers: [
            makeClaudeProvider({
              usageLimits: {
                checkedAt: T0,
                windows: [{ kind: "session", id: "session", label: "5h", usedPercent: 100 }],
              },
            }),
          ],
        });
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();
      expect(animate).toHaveBeenCalledTimes(3);

      // Exhausted provider WITH active load on that provider raises genuine fault + fault impulse.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-claude": makeTelemetryEntry({
              key: "seat-claude",
              owningThreadId: "thread-1",
              subagentId: "seat-claude",
              providerInstanceId: "claudeAgent",
              providerDriver: "claudeAgent",
              phase: "tool_running",
            }),
          },
        });
      });
      expect(animate).toHaveBeenCalledTimes(4);
      expect(rail.dataset.impulseTone).toBe("fault");
      expect(topbar.getAttribute("data-overdrive-fault")).toBe("true");

      // Settling the active seat clears the fault tension cleanly.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-claude": makeTelemetryEntry({
              key: "seat-claude",
              owningThreadId: "thread-1",
              subagentId: "seat-claude",
              providerInstanceId: "claudeAgent",
              providerDriver: "claudeAgent",
              phase: "completed",
              completedAtMs: 3_000,
            }),
          },
        });
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();
    } finally {
      delete document.documentElement.dataset.hud;
    }
  });

  it("scopes Overdrive fault tension to live/active faults and clears crimson tension when faults settle or are superseded", () => {
    seedTopbarState();
    document.documentElement.dataset.hud = "overdrive";
    try {
      // Stale historical failed subagent resting in telemetry NEVER raises crimson tension.
      useCockpitStore.setState({
        hudIntensity: "overdrive",
        subagentTelemetryByKey: {
          "stale-fail": makeTelemetryEntry({
            key: "stale-fail",
            owningThreadId: "thread-1",
            subagentId: "stale-fail",
            waveId: "run-old:wave-0",
            phase: "failed",
            completedAtMs: 1_000,
          }),
        },
      });

      act(() => {
        root.render(<SynapticTopbar compact={false} />);
      });
      const topbar = container.querySelector<HTMLElement>('[data-slot="synaptic-topbar"]')!;
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();

      // Active wave with an unresolved failed sibling raises live fault tension.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "stale-fail": makeTelemetryEntry({
              key: "stale-fail",
              owningThreadId: "thread-1",
              subagentId: "stale-fail",
              waveId: "run-old:wave-0",
              phase: "failed",
              completedAtMs: 1_000,
            }),
            "wave-fail": makeTelemetryEntry({
              key: "wave-fail",
              owningThreadId: "thread-1",
              subagentId: "wave-fail",
              waveId: "run-live:wave-1",
              phase: "failed",
              completedAtMs: 2_000,
            }),
            "wave-running": makeTelemetryEntry({
              key: "wave-running",
              owningThreadId: "thread-1",
              subagentId: "wave-running",
              waveId: "run-live:wave-1",
              phase: "tool_running",
            }),
          },
        });
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBe("true");

      // Superseding the failed seat resolves the fault even while the wave continues running.
      act(() => {
        useCockpitStore.setState((state) => ({
          subagentTelemetryByKey: {
            ...state.subagentTelemetryByKey,
            "wave-retry": {
              ...makeTelemetryEntry({
                key: "wave-retry",
                owningThreadId: "thread-1",
                subagentId: "wave-retry",
                waveId: "run-live:wave-1",
                phase: "tool_running",
              }),
              supersedes: "wave-fail",
            },
          },
        }));
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();

      // When another failure occurs and then the running sibling settles, crimson tension clears.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "wave-fail-2": makeTelemetryEntry({
              key: "wave-fail-2",
              owningThreadId: "thread-1",
              subagentId: "wave-fail-2",
              waveId: "run-live:wave-2",
              phase: "failed",
              completedAtMs: 3_000,
            }),
            "wave-running-2": makeTelemetryEntry({
              key: "wave-running-2",
              owningThreadId: "thread-1",
              subagentId: "wave-running-2",
              waveId: "run-live:wave-2",
              phase: "tool_running",
            }),
          },
        });
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBe("true");

      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "wave-fail-2": makeTelemetryEntry({
              key: "wave-fail-2",
              owningThreadId: "thread-1",
              subagentId: "wave-fail-2",
              waveId: "run-live:wave-2",
              phase: "failed",
              completedAtMs: 3_000,
            }),
            "wave-running-2": makeTelemetryEntry({
              key: "wave-running-2",
              owningThreadId: "thread-1",
              subagentId: "wave-running-2",
              waveId: "run-live:wave-2",
              phase: "completed",
              completedAtMs: 4_000,
            }),
          },
        });
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();

      // Exhausted Claude with active load ONLY on healthy Codex does NOT raise crimson tension.
      act(() => {
        useCockpitStore.setState({
          providers: [
            makeClaudeProvider({
              usageLimits: {
                checkedAt: T0,
                windows: [{ kind: "session", id: "session", label: "5h", usedPercent: 100 }],
              },
            }),
            makeProvider({ instanceId: "codex", driver: "codex", displayName: "Codex" }),
          ],
          subagentTelemetryByKey: {
            "codex-seat": makeTelemetryEntry({
              key: "codex-seat",
              owningThreadId: "thread-1",
              subagentId: "codex-seat",
              providerInstanceId: "codex",
              providerDriver: "codex",
              phase: "tool_running",
            }),
          },
        });
      });
      expect(topbar.getAttribute("data-overdrive-fault")).toBeNull();
    } finally {
      delete document.documentElement.dataset.hud;
    }
  });

  it("memoizes Overdrive fleet signal on telemetry and provider references so unrelated streaming updates do zero workingSet scanning", () => {
    seedTopbarState();
    document.documentElement.dataset.hud = "overdrive";
    const workingSetReads = vi.fn();

    const makeTrackedSeat = (key: string, path: string) => {
      const seat = makeTelemetryEntry({
        key,
        owningThreadId: "thread-1",
        subagentId: key,
        phase: "tool_running",
        cwd: "/repo",
      });
      Object.defineProperty(seat, "workingSet", {
        enumerable: true,
        get() {
          workingSetReads(key);
          return [{ path, op: "edit", at: 1_000, source: "push" }];
        },
      });
      return seat;
    };

    try {
      useCockpitStore.setState({
        hudIntensity: "overdrive",
        subagentTelemetryByKey: {
          "seat-1": makeTrackedSeat("seat-1", "src/a.ts"),
          "seat-2": makeTrackedSeat("seat-2", "src/b.ts"),
        },
      });

      act(() => {
        root.render(<SynapticTopbar compact={false} />);
      });
      const readsAfterMount = workingSetReads.mock.calls.length;
      expect(readsAfterMount).toBeGreaterThanOrEqual(2);

      // Unrelated streaming deltas keep subagentTelemetryByKey & providers references intact -> zero rescanning.
      act(() => {
        useCockpitStore.setState({
          globalNeedsYouCount: 4,
          connectionState: "reconnecting",
          draftsByThreadId: { "thread-1": { text: "delta 1", attachments: [] } },
        });
        useCockpitStore.setState({
          globalNeedsYouCount: 5,
          draftsByThreadId: { "thread-1": { text: "delta 2", attachments: [] } },
        });
      });
      expect(workingSetReads).toHaveBeenCalledTimes(readsAfterMount);

      // New telemetry object reference invalidates memoization and rescans.
      act(() => {
        useCockpitStore.setState((state) => ({
          subagentTelemetryByKey: { ...state.subagentTelemetryByKey },
        }));
      });
      expect(workingSetReads.mock.calls.length).toBeGreaterThan(readsAfterMount);
    } finally {
      delete document.documentElement.dataset.hud;
    }
  });

  it("cancels in-flight Overdrive WAAPI impulses immediately when leaving Overdrive, when prefers-reduced-motion turns on, or on unmount", () => {
    seedTopbarState();
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const originalMatchMedia = window.matchMedia;
    let reduced = false;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        get matches() {
          return reduced && query.includes("prefers-reduced-motion");
        },
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn((_type: string, fn: (event: MediaQueryListEvent) => void) => {
          listeners.add(fn);
        }),
        removeEventListener: vi.fn((_type: string, fn: (event: MediaQueryListEvent) => void) => {
          listeners.delete(fn);
        }),
        dispatchEvent: vi.fn(),
      })),
    });

    const makePendingAnim = () => {
      const deferred = Promise.withResolvers<Animation>();
      return {
        cancel: vi.fn(),
        finished: deferred.promise,
      } as unknown as Animation;
    };

    document.documentElement.dataset.hud = "overdrive";
    try {
      useCockpitStore.setState({ hudIntensity: "overdrive", subagentTelemetryByKey: {} });
      act(() => {
        root.render(<SynapticTopbar compact={false} />);
      });

      const rail = container.querySelector<HTMLElement>("[data-overdrive-impulse-rail]")!;
      const anim1 = makePendingAnim();
      const anim2 = makePendingAnim();
      const anim3 = makePendingAnim();
      const animate = vi
        .fn<HTMLElement["animate"]>()
        .mockReturnValueOnce(anim1)
        .mockReturnValueOnce(anim2)
        .mockReturnValueOnce(anim3);
      rail.animate = animate;

      // 1. Trigger impulse, then leave Overdrive -> cancels anim1 immediately.
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-1": makeTelemetryEntry({
              key: "seat-1",
              owningThreadId: "thread-1",
              subagentId: "seat-1",
              phase: "tool_running",
            }),
          },
        });
      });
      expect(animate).toHaveBeenCalledTimes(1);
      expect(anim1.cancel).not.toHaveBeenCalled();

      act(() => {
        document.documentElement.dataset.hud = "tactical";
        useCockpitStore.setState({ hudIntensity: "tactical" });
      });
      expect(anim1.cancel).toHaveBeenCalledTimes(1);
      expect(rail.dataset.impulseTone).toBeUndefined();

      // 2. Re-enter Overdrive, trigger impulse, then enable prefers-reduced-motion -> cancels anim2 immediately.
      document.documentElement.dataset.hud = "overdrive";
      act(() => {
        useCockpitStore.setState({ hudIntensity: "overdrive", subagentTelemetryByKey: {} });
      });
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-2": makeTelemetryEntry({
              key: "seat-2",
              owningThreadId: "thread-1",
              subagentId: "seat-2",
              phase: "tool_running",
            }),
          },
        });
      });
      expect(animate).toHaveBeenCalledTimes(2);
      expect(anim2.cancel).not.toHaveBeenCalled();

      act(() => {
        reduced = true;
        for (const listener of listeners) {
          listener({ matches: true } as MediaQueryListEvent);
        }
      });
      expect(anim2.cancel).toHaveBeenCalledTimes(1);

      // 3. Re-enable motion, trigger impulse, then unmount SynapticTopbar -> cancels anim3 immediately.
      reduced = false;
      act(() => {
        useCockpitStore.setState({
          subagentTelemetryByKey: {
            "seat-2": makeTelemetryEntry({
              key: "seat-2",
              owningThreadId: "thread-1",
              subagentId: "seat-2",
              phase: "completed",
              completedAtMs: 5_000,
            }),
          },
        });
      });
      expect(animate).toHaveBeenCalledTimes(3);
      expect(anim3.cancel).not.toHaveBeenCalled();

      act(() => {
        root.render(null);
      });
      expect(anim3.cancel).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(0);
    } finally {
      delete document.documentElement.dataset.hud;
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("translates DRAINING in Serbian Cyrillic shell catalog as ПРАЖЊЕЊЕ", async () => {
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(getT("shell")("DRAINING")).toBe("ПРАЖЊЕЊЕ");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("keeps the Synapse topbar breadcrumb stable across active pane switches in split view", async () => {
    seedTopbarState();
    useCockpitStore.setState((state) => ({
      activeLens: "synapse",
      activeThreadId: "thread-1",
      shell: {
        ...state.shell,
        projectsById: {
          ...state.shell.projectsById,
          "proj-2": makeProject({ id: "proj-2", title: "Polaris" }),
        },
        threadsById: {
          ...state.shell.threadsById,
          "thread-2": makeThreadShell("thread-2", {
            projectId: "proj-2",
            title: "VE-Audit",
          }),
        },
      },
      workspace: {
        order: ["thread-1", "thread-2"],
        recent: ["thread-1", "thread-2"],
        count: 2,
        focus: false,
        replacement: null,
      },
    }));

    let commits = 0;
    act(() => {
      root.render(
        <Profiler
          id="topbar-split"
          onRender={() => {
            commits += 1;
          }}
        >
          <SynapticTopbar compact={false} fusedStream={false} />
        </Profiler>,
      );
    });

    const lens = container.querySelector('[data-slot="synaptic-topbar-lens"]')!;
    expect(lens.textContent).toBe("SYNAPSE // 2 PANES");

    // Switching active focus between side-by-side panes never jumps the topbar title or re-renders it.
    const commitsAfterMount = commits;
    act(() => {
      useCockpitStore.setState({ activeThreadId: "thread-2" });
    });
    expect(lens.textContent).toBe("SYNAPSE // 2 PANES");
    expect(commits).toBe(commitsAfterMount);

    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(lens.textContent).toBe("СИНАПСА // 2 ОКНА");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }

    // Returning to a single pane restores the active session breadcrumb when unfused.
    act(() => {
      useCockpitStore.setState({
        workspace: {
          order: ["thread-2"],
          recent: ["thread-2"],
          count: 1,
          focus: false,
          replacement: null,
        },
      });
    });
    expect(lens.textContent).toBe("SYNAPSE // Polaris / VE-Audit");
  });

  it("renders the Overdrive telemetry badge and marks live activity only in Overdrive", () => {
    seedTopbarState();
    act(() => {
      root.render(<SynapticTopbar compact={false} />);
    });

    const topbar = container.querySelector<HTMLElement>('[data-slot="synaptic-topbar"]')!;
    expect(topbar.querySelector('[data-slot="overdrive-badge"]')).toBeNull();
    expect(topbar.getAttribute("data-overdrive-active")).toBeNull();

    act(() => {
      useCockpitStore.setState({ hudIntensity: "overdrive" });
    });
    expect(topbar.querySelector('[data-slot="overdrive-badge"]')).not.toBeNull();
    expect(topbar.getAttribute("data-overdrive-active")).toBeNull();

    act(() => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            "thread-1": makeThreadShell("thread-1", {
              projectId: "proj-1",
              title: "Active Overdrive run",
              activeRunId: "run-live",
              status: "running",
            }),
          },
        },
      }));
    });
    expect(topbar.getAttribute("data-overdrive-active")).toBe("true");
  });
});
