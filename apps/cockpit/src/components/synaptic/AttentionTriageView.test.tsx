// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import {
  T0,
  T0_MS,
  findButtonByText,
  makeChildShell,
  makeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { AttentionTriageView } from "./AttentionTriageView.tsx";

vi.mock("../NeedsYouTray.tsx", () => ({
  NeedsYouTray: ({ threadId }: { threadId: string }) => (
    <div data-testid="needs-you-tray">{threadId}</div>
  ),
}));

const TRIAGE_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-triage.css"),
  "utf8",
);

type Pending = NonNullable<WireOrchestrationV2ThreadShell["pendingOperatorActions"]>[number];

const at = (minute: number) => `2026-11-27T10:0${minute}:00.000Z`;
const pending = (kind: Pending["kind"], id: string, summary: string, createdAt: string) => ({
  kind,
  id,
  summary,
  createdAt,
});

const ROOT = makeThreadShell("thread-1", {
  title: "Ship Synaptic",
  branch: "feat/synaptic",
  worktreePath: null,
  pendingOperatorActions: [
    pending("approval", "req-approval", "Run pnpm install", at(0)),
    pending("question", "req-question", "Which layout?", at(1)),
  ],
  pendingOperatorActionCount: 2,
});

const SEAT = makeChildShell("child-1", {
  title: "Seat Audit",
  branch: "seat/audit",
  worktreePath: "/worktrees/child-abc123",
  pendingOperatorActions: [
    pending("secret", "req-secret", "Provide GITHUB_TOKEN", at(2)),
    pending("paused_task", "pause-1", "Turn limit reached", at(3)),
  ],
  pendingOperatorActionCount: 2,
});

function seedShell(threads: ReadonlyArray<WireOrchestrationV2ThreadShell>) {
  useCockpitStore.setState({
    activeLens: "triage",
    shell: {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: { "proj-1": makeProject({ title: "Hobotnica" }) },
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    },
  });
}

function press(key: string, target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function approvalItem(
  requestId: string,
  prompt: string,
  overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> = {},
): WireOrchestrationV2ApprovalRequestTurnItem {
  return {
    id: `item-${requestId}`,
    type: "approval_request",
    threadId: "thread-1",
    runId: "run-1",
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting",
    title: "Run command",
    startedAt: T0,
    completedAt: null,
    updatedAt: T0,
    requestId,
    requestKind: "command",
    prompt,
    ...overrides,
  };
}

/** Seeds a root thread whose approvals the hydrated projection details, and mocks dispatch. */
function seedApprovals(items: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>) {
  const root = makeThreadShell("thread-1", {
    title: "Ship Synaptic",
    worktreePath: null,
    runtimeMode: "approval-required",
    pendingOperatorActions: [
      ...items.map((item, index) => pending("approval", item.requestId, item.prompt!, at(index))),
      pending("secret", "req-secret", "Provide GITHUB_TOKEN", at(9)),
    ],
    pendingOperatorActionCount: items.length + 1,
  });
  seedShell([root]);
  const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
  useCockpitStore.setState({ dispatchCommand });
  return {
    dispatchCommand,
    hydrate: () =>
      act(() => {
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: makeProjection("thread-1", { turnItems: [...items] }),
          },
        }));
      }),
  };
}

const responses = (dispatchCommand: ReturnType<typeof vi.fn>) =>
  dispatchCommand.mock.calls.map(([command]) => [
    command.type,
    command.threadId,
    command.requestId,
    command.decision,
  ]);

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

function streamActiveThread(patch: {
  readonly projectionThreadId?: string;
  readonly unavailable?: boolean;
}) {
  act(() => {
    useCockpitStore.setState((state) => ({
      activeThread: {
        ...state.activeThread,
        ...(patch.projectionThreadId === undefined
          ? {}
          : { projection: makeProjection(patch.projectionThreadId) }),
        ...(patch.unavailable === undefined ? {} : { unavailable: patch.unavailable }),
      },
    }));
  });
}

describe("AttentionTriageView", () => {
  let root: Root;
  let container: HTMLDivElement;

  useCockpitTestRoot((view) => {
    root = view.root;
    container = view.container;
  });

  const render = (props: Parameters<typeof AttentionTriageView>[0] = {}) => {
    act(() => root.render(<AttentionTriageView {...props} />));
  };
  const cards = () => [...container.querySelectorAll<HTMLButtonElement>(".syn-triage-card")];
  const selectedText = () =>
    container.querySelector('.syn-triage-card[aria-current="true"]')?.textContent ?? "";
  const stage = () => container.querySelector('[aria-label="Deep context stage"]');

  it("renders the priority queue with live filter counts and type pills", () => {
    seedShell([ROOT, SEAT]);
    render();

    const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    expect(tabs).toEqual([
      "All (4)",
      "Approvals (1)",
      "Secrets (1)",
      "Questions (1)",
      "Paused (1)",
      "Stalled (0)",
    ]);
    expect(cards().map((card) => card.querySelector(".syn-triage-pill")?.textContent)).toEqual([
      "EXEC APPROVAL",
      "OPERATOR QUESTION",
      "SECRET REQUEST",
      "PAUSED SEAT",
    ]);
    expect(cards()[2]?.textContent).toContain("Hobotnica · Ship Synaptic · Seat Audit");
    expect(container.textContent).toContain("J/K Navigate · 1-9 Jump · Esc Return");
    expect(container.textContent).toContain("A Approve · D Deny · X Select");

    const secrets = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')][2]!;
    act(() => secrets.click());
    expect(cards()).toHaveLength(1);
    expect(selectedText()).toContain("Provide GITHUB_TOKEN");
  });

  it("navigates with J/K, arrows and 1-9 but ignores keys typed into editable fields", () => {
    seedShell([ROOT, SEAT]);
    render();
    expect(selectedText()).toContain("Run pnpm install");

    press("j");
    expect(selectedText()).toContain("Which layout?");
    press("ArrowDown");
    expect(selectedText()).toContain("Provide GITHUB_TOKEN");
    press("k");
    expect(selectedText()).toContain("Which layout?");
    press("4");
    expect(selectedText()).toContain("Turn limit reached");
    press("j");
    expect(selectedText()).toContain("Turn limit reached");
    press("9");
    expect(selectedText()).toContain("Turn limit reached");
    press("1");
    expect(selectedText()).toContain("Run pnpm install");

    const input = document.createElement("input");
    container.appendChild(input);
    press("j", input);
    expect(selectedText()).toContain("Run pnpm install");
  });

  it("hydrates the selected destination without leaving the triage lens and focuses its card", () => {
    seedShell([ROOT, SEAT]);
    const selectThread = vi.spyOn(useCockpitStore.getState(), "selectThread");
    render();

    expect(selectThread).toHaveBeenCalledWith("thread-1", { keepLens: true });
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-1");
    expect(useCockpitStore.getState().activeLens).toBe("triage");
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      requestId: "req-approval",
      sourceAction: { threadId: "thread-1", kind: "approval" },
    });

    selectThread.mockClear();
    press("2");
    expect(selectThread).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().focusNeedsYouTarget.requestId).toBe("req-question");

    press("4");
    expect(selectThread).toHaveBeenCalledWith("child-1", { keepLens: true });
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      pausedSubagentId: "pause-1",
    });
    expect(useCockpitStore.getState().activeLens).toBe("triage");
  });

  it("holds the deck placeholder until the destination projection has streamed in", async () => {
    seedShell([ROOT, SEAT]);
    render();
    const deck = () => container.querySelector('[aria-label="Resolution deck"]');
    const tray = () => container.querySelector('[data-testid="needs-you-tray"]');
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(useCockpitStore.getState().activeThread.threadId).toBe("thread-1");
    expect(tray()).toBeNull();
    expect(deck()?.textContent).toContain("Hydrating thread context");

    streamActiveThread({ projectionThreadId: "thread-1" });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(tray()?.textContent).toBe("thread-1");

    // Switching to a seat resets the projection; a stale root projection never mounts the deck.
    press("4");
    expect(useCockpitStore.getState().activeThread.threadId).toBe("child-1");
    expect(tray()).toBeNull();
    streamActiveThread({ projectionThreadId: "thread-1" });
    expect(tray()).toBeNull();
    expect(deck()?.textContent).toContain("Hydrating thread context");

    // A destination the server reports as unavailable still mounts the deck so it can explain why.
    streamActiveThread({ unavailable: true });
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(tray()?.textContent).toBe("child-1");
  });

  it("shows blast radius telemetry and zero-leak vault seals for a seat secret", () => {
    seedShell([ROOT, SEAT]);
    render();
    expect(stage()?.textContent).toContain("MAIN CHECKOUT");
    expect(stage()?.textContent).toContain("ROOT ORCHESTRATOR");
    expect(stage()?.textContent).toContain("SUPERVISED GATE");
    expect(container.querySelector('[aria-label="Zero-leak secret vault"]')).toBeNull();

    press("3");
    const text = stage()?.textContent ?? "";
    expect(text).toContain("ISOLATED WORKTREE");
    expect(text).toContain("child-abc123");
    expect(text).toContain("SUBAGENT SEAT");
    expect(text).toContain("0600 TMPFS · ZERO-LEAK");
    const crumbs = [...(stage()?.querySelectorAll('[aria-label="Provenance"] li') ?? [])].map(
      (crumb) => crumb.textContent,
    );
    expect(crumbs).toEqual(["Hobotnica", "Ship Synaptic", "Seat Audit", "seat/audit"]);
    const vault = container.querySelector('[aria-label="Zero-leak secret vault"]');
    expect(
      [...(vault?.querySelectorAll(".syn-triage-pill") ?? [])].map((pill) => pill.textContent),
    ).toEqual(["DELIVERY: 0600 TMPFS FILE", "REDACTED FROM LOGS & EVENTS", "THREAD-BOUND HMAC"]);
  });

  it("opens the selected destination in Synapse and keeps its exact card focused", () => {
    seedShell([ROOT, SEAT]);
    const onOpenThread = vi.fn((threadId: string) => {
      // A root switch clears the focus target, so the view must request it after opening.
      useCockpitStore.getState().requestFocusNeedsYou();
      useCockpitStore.getState().selectThread(threadId);
    });
    render({ onOpenThread });
    press("4");
    act(() => findButtonByText(container, "Open in Synapse")?.click());
    expect(onOpenThread).toHaveBeenCalledWith("child-1");
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(useCockpitStore.getState().activeThreadId).toBe("child-1");
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      pausedSubagentId: "pause-1",
    });

    act(() => useCockpitStore.setState({ activeLens: "triage" }));
    render();
    press("2");
    act(() => useCockpitStore.getState().requestFocusNeedsYou());
    expect(useCockpitStore.getState().focusNeedsYouTarget.requestId).toBeNull();
    act(() => findButtonByText(container, "Open in Synapse")?.click());
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-1");
    expect(useCockpitStore.getState().focusNeedsYouTarget).toMatchObject({
      requestId: "req-question",
    });
  });

  it("leaves Escape to the App arbiter instead of switching lenses itself", () => {
    seedShell([ROOT, SEAT]);
    render();
    const event = press("Escape");
    expect(event.defaultPrevented).toBe(false);
    expect(useCockpitStore.getState().activeLens).toBe("triage");
    press("j");
    expect(selectedText()).toContain("Which layout?");
  });

  it("lights the blast radius radar at the perimeter the selected seat can reach", () => {
    seedShell([ROOT, makeChildShell("child-1", { ...SEAT, runtimeMode: "auto" })]);
    render();
    const radar = () => container.querySelector(".syn-triage-radar");
    expect(radar()?.getAttribute("data-scope")).toBe("full-access");
    expect(radar()?.querySelector("svg")?.getAttribute("aria-label")).toBe(
      "Blast radius: full access",
    );
    expect(radar()?.textContent).toBe("FULL ACCESS BREACH");
    expect(
      [...(radar()?.querySelectorAll('[data-lit="true"]') ?? [])].map((ring) =>
        ring.getAttribute("data-ring"),
      ),
    ).toEqual(["full-access", "main", "worktree"]);

    press("3");
    expect(radar()?.getAttribute("data-scope")).toBe("worktree");
    expect(radar()?.textContent).toBe("WORKTREE PERIMETER");
    expect(
      [...(radar()?.querySelectorAll('[data-lit="true"]') ?? [])].map((ring) =>
        ring.getAttribute("data-ring"),
      ),
    ).toEqual(["worktree"]);
  });

  it("approves and denies the selected simple approval with A and D, never escalations or secrets", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-simple", "vp test run a.test.ts"),
      approvalItem("req-full", "git push --force", { fullAccessOverride: "ask_rule" }),
      approvalItem("req-warned", "rm -rf build", {
        options: [
          { decision: "accept", label: "Approve" },
          { decision: "acceptForSession", label: "Session", warning: "Grants every rm" },
        ],
      }),
    ]);
    render();

    // Details are not hydrated yet, so the strike refuses instead of guessing.
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(stage()?.textContent).toContain("Approval details are not loaded yet");

    hydrate();
    press("a");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-simple", "accept"],
    ]);

    dispatchCommand.mockClear();
    press("2");
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(stage()?.textContent).toContain("Escalated request");

    press("3");
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(stage()?.textContent).toContain("An option carries a warning");

    press("d");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-warned", "decline"],
    ]);

    dispatchCommand.mockClear();
    press("4");
    expect(selectedText()).toContain("Provide GITHUB_TOKEN");
    const event = press("a");
    press("d");
    await flush();
    expect(event.defaultPrevented).toBe(false);
    expect(dispatchCommand).not.toHaveBeenCalled();

    press("1");
    const input = document.createElement("input");
    container.appendChild(input);
    press("a", input);
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("batches safe command approvals by prefix and leaves warned, escalated and secret items out", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-a", "vp test run a.test.ts"),
      approvalItem("req-b", "vp test run b.test.ts"),
      approvalItem("req-c", "CI=1 vp test run c.test.ts"),
      approvalItem("req-warned", "vp test run d.test.ts", {
        options: [{ decision: "accept", label: "Approve", warning: "Touches main" }],
      }),
      approvalItem("req-hooks", "vp test run e.test.ts", {
        pushHooks: { branch: "main", files: [], commands: [] },
      }),
    ]);
    render();
    expect(container.querySelector('[aria-label="Batch strikes"]')).toBeNull();

    hydrate();
    const batch = container.querySelector('[data-batch-prefix="vp test"]');
    expect(batch?.textContent).toContain("▣ 3× EXEC · vp test …");
    const strike = batch?.querySelector<HTMLButtonElement>("[data-batch-strike]");
    expect(strike?.textContent).toBe("APPROVE 3");

    act(() => strike?.click());
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-a", "accept"],
      ["runtime-request.respond", "thread-1", "req-b", "accept"],
      ["runtime-request.respond", "thread-1", "req-c", "accept"],
    ]);
  });

  it("asks for a second confirmation before approving a batch larger than five", async () => {
    const { dispatchCommand, hydrate } = seedApprovals(
      Array.from({ length: 6 }, (_, index) =>
        approvalItem(`req-${index}`, `vp test run seat-${index}.test.ts`),
      ),
    );
    render();
    hydrate();
    const strike = () => container.querySelector<HTMLButtonElement>("[data-batch-strike]");
    expect(strike()?.textContent).toBe("APPROVE 6");

    act(() => strike()?.click());
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(strike()?.textContent).toBe("CONFIRM APPROVE 6");

    act(() => strike()?.click());
    await flush();
    expect(dispatchCommand).toHaveBeenCalledTimes(6);
    expect(new Set(responses(dispatchCommand).map(([, , requestId]) => requestId))).toEqual(
      new Set(["req-0", "req-1", "req-2", "req-3", "req-4", "req-5"]),
    );
    expect(responses(dispatchCommand).every(([, , , decision]) => decision === "accept")).toBe(
      true,
    );
  });

  it("toggles batch selection with X and only approves the safe selected items", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-simple", "pnpm lint"),
      approvalItem("req-full", "git push", { fullAccessOverride: "provider_check" }),
    ]);
    render();
    hydrate();
    const checks = () => [...container.querySelectorAll<HTMLElement>('[role="checkbox"]')];
    expect(checks()).toHaveLength(2);

    press("x");
    expect(checks()[0]?.getAttribute("aria-checked")).toBe("true");
    press("2");
    press("x");
    expect(checks().map((check) => check.getAttribute("aria-checked"))).toEqual(["true", "true"]);
    const bar = container.querySelector("[data-selection-strike]");
    expect(bar?.textContent).toContain("▣ 2 SELECTED · 1 held for the deck");

    act(() => findButtonByText(bar!, "APPROVE 1")?.click());
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-simple", "accept"],
    ]);

    // X on a secret row has nothing to select.
    press("3");
    press("x");
    expect(checks().map((check) => check.getAttribute("aria-checked"))).toEqual(["false", "true"]);
  });

  it("surfaces flatlined seats as a stalled category with steer, stop and resume", async () => {
    const NOW = T0_MS + 30 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    const seat = (key: string, lastTurnActivityAtMs: number) =>
      makeTelemetryEntry({
        key,
        subagentId: `sub-${key}`,
        owningThreadId: "thread-1",
        childThreadId: key,
        title: `Seat ${key}`,
        waveId: "run-7:wave-0",
        lastTurnActivityAtMs,
      });
    seedShell([
      ROOT,
      makeChildShell("hung", { title: "Seat hung", activeRunId: "child-run-1" }),
      makeChildShell("busy", {
        title: "Seat busy",
        pendingBackgroundTasks: [{ kind: "background_task", taskId: "bg-1" }],
      }),
    ]);
    useCockpitStore.setState({
      stopSubagent,
      dispatchCommand,
      subagentTelemetryByKey: {
        hung: seat("hung", NOW - 4 * 60_000),
        busy: seat("busy", NOW - 20 * 60_000),
        fresh: seat("fresh", NOW - 30_000),
      },
    });
    render();

    const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    expect(tabs).toContain("Stalled (1)");
    expect(tabs[0]).toBe("All (3)");
    const stalledCard = container.querySelector('[data-triage-kind="stalled"]');
    expect(stalledCard?.textContent).toContain("FLATLINE");
    expect(stalledCard?.textContent).toContain("Seat hung");
    expect(stalledCard?.textContent).toContain("4m");

    press("3");
    const card = container.querySelector('[aria-label="Flatline seat"]');
    expect(card?.textContent).toContain("FLATLINE 4m");
    expect(card?.querySelector('svg[data-stalled="true"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Resolution deck"]')).toBeNull();

    // Lowercase k still navigates; recovery keys need Shift.
    press("k");
    expect(selectedText()).toContain("Which layout?");
    expect(stopSubagent).not.toHaveBeenCalled();
    press("3");

    press("S");
    await flush();
    expect(dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "hung",
        text: "status?",
        dispatchMode: { type: "steer_active", targetRunId: "child-run-1" },
      }),
    );

    press("R");
    await flush();
    expect(dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: "hung",
        text: "Continue the task from where you stopped.",
      }),
    );

    press("K");
    await flush();
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: "sub-hung",
      childThreadId: "hung",
      runId: "run-7",
    });

    act(() => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === "Stalled (1)")
        ?.click();
    });
    expect(cards()).toHaveLength(1);
  });

  it("renders the inbox zero state when nothing is pending", () => {
    seedShell([makeThreadShell("thread-idle", { createdAt: T0 })]);
    render();
    expect(container.textContent).toContain("INBOX ZERO · ALL FLEET SIGNALS CLEAR");
    expect(cards()).toHaveLength(0);

    act(() => findButtonByText(container, "Return to Constellation")?.click());
    expect(useCockpitStore.getState().activeLens).toBe("constellation");
    act(() => findButtonByText(container, "Return to Synapse")?.click());
    expect(useCockpitStore.getState().activeLens).toBe("synapse");
  });
  it("lays the deck, telemetry and stacked queue out without centering or early collapse", () => {
    const rule = (selector: string) => TRIAGE_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(rule(".syn-triage-telemetry")).toContain(
      "grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));",
    );
    expect(TRIAGE_CSS).not.toContain("max-width: 1180px");
    expect(rule(".syn-triage-deck")).toContain("--stream-measure: 100%;");
    expect(rule('.syn-triage-deck section[aria-label="Needs You action tray"] > div')).toContain(
      "margin-inline: 0;",
    );
    const stacked = TRIAGE_CSS.split("@media (max-width: 880px) {")[1]?.split("\n}")[0] ?? "";
    expect(stacked).toMatch(/\.syn-triage-queue \{\s*border-right: 0;\s*border-bottom: 1px solid/);
    expect(TRIAGE_CSS).not.toMatch(/rgba\(|0 0 \d+px -\d+px var\(/);
  });
});
