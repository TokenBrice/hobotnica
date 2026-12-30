import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { closeContextMenu, openContextMenu } from "../../state/contextMenu.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import {
  T0,
  T0_MS,
  findButtonByText,
  flushMicrotasks,
  makeChildShell,
  makeProject,
  makeProjection,
  makeTelemetryEntry,
  makeThreadShell,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import type { NeedsYouTrayProps } from "../NeedsYouTray.tsx";
import { AttentionTriageView } from "./AttentionTriageView.tsx";
import { SynapticDock } from "./SynapticDock.tsx";
import { SynapticTopbar } from "./SynapticTopbar.tsx";

const trayMode = vi.hoisted(() => ({ real: false }));

// The stand-in shows the single controlled card, as the real tray does; integration tests mount
// the real tray instead.
vi.mock("../NeedsYouTray.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../NeedsYouTray.tsx")>();
  return {
    ...actual,
    NeedsYouTray: (props: NeedsYouTrayProps) =>
      trayMode.real ? (
        <actual.NeedsYouTray {...props} />
      ) : (
        <div data-testid="needs-you-tray">
          {props.threadId}
          <div data-needs-you-card="true" data-card-key={props.activeRequestKey ?? undefined} />
        </div>
      ),
  };
});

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

function press(
  key: string,
  target: EventTarget = window,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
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

/** A Codex approval, whose prompt states the full command and the directory it runs in. */
const codexItem = (
  requestId: string,
  command: string,
  overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> = {},
) =>
  approvalItem(requestId, `${command}\ncwd /repo`, {
    nativeItemRef: { driver: "codex", nativeId: requestId, strength: "strong" },
    ...overrides,
  });

async function settleDeck() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

function approvalRoot(items: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>) {
  return makeThreadShell("thread-1", {
    title: "Ship Synaptic",
    worktreePath: null,
    runtimeMode: "approval-required",
    pendingOperatorActions: [
      ...items.map((item, index) => pending("approval", item.requestId, item.prompt!, at(index))),
      pending("secret", "req-secret", "Provide GITHUB_TOKEN", at(9)),
    ],
    pendingOperatorActionCount: items.length + 1,
  });
}

function approvalProjection(items: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>) {
  return makeProjection(
    "thread-1",
    {
      runtimeRequests: items.map((item) => ({
        id: item.requestId,
        nodeId: "node-1",
        providerTurnId: null,
        nativeRequestRef: item.nativeItemRef,
        kind: item.requestKind,
        status: "pending" as const,
        responseCapability: { type: "live" as const, providerSessionId: "sess-1" },
        createdAt: T0,
        resolvedAt: null,
      })),
      turnItems: [...items],
    },
    { title: "Ship Synaptic", runtimeMode: "approval-required" },
  );
}

/** Seeds a root thread whose approvals the hydrated projection details, and mocks dispatch. */
function seedApprovals(items: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>) {
  seedShell([approvalRoot(items)]);
  const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
  useCockpitStore.setState({ dispatchCommand });
  return {
    dispatchCommand,
    hydrate: async () => {
      act(() => {
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            synchronized: true,
            projection: approvalProjection(items),
          },
        }));
      });
      await settleDeck();
    },
    /** Swaps the pending approvals in place, as a fresh shell and projection push would. */
    replace: async (next: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>) => {
      act(() => {
        useCockpitStore.setState((state) => ({
          shell: { ...state.shell, threadsById: { "thread-1": approvalRoot(next) } },
          activeThread: { ...state.activeThread, projection: approvalProjection(next) },
        }));
      });
      await settleDeck();
    },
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
  afterEach(() => {
    trayMode.real = false;
    closeContextMenu();
    act(() => void setLanguage("en"));
  });

  const render = (props: Parameters<typeof AttentionTriageView>[0] = {}) => {
    act(() => root.render(<AttentionTriageView {...props} />));
  };
  const cards = () => [...container.querySelectorAll<HTMLButtonElement>(".syn-triage-card")];
  const selectedText = () =>
    container.querySelector('.syn-triage-card[aria-current="true"]')?.textContent ?? "";
  const stage = () => container.querySelector('[aria-label="Deep context stage"]');

  it("opens a background wait under Questions without mounting a request tray", () => {
    const onOpenThread = vi.fn();
    seedShell([
      makeThreadShell("waiting", {
        pendingBackgroundTasks: [
          {
            taskId: "login",
            kind: "command",
            description: "Complete sign-in",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: at(0),
          },
        ],
      }),
    ]);
    render({ onOpenThread });
    const questions = findButtonByText(container, "Questions (1)");
    act(() => questions!.click());
    expect(cards()).toHaveLength(1);
    expect(selectedText()).toContain("ACTION NEEDED");
    expect(stage()?.textContent).toContain("Complete sign-in");
    expect(stage()?.querySelector(".tabular-nums")).not.toBeNull();
    expect(stage()?.querySelector('[aria-label="Resolution deck"]')).toBeNull();
    act(() => findButtonByText(container, "Open thread")!.click());
    expect(onOpenThread).toHaveBeenCalledWith("waiting");
  });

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
    expect(cards()[2]?.textContent).toContain("Hobotnica › Ship Synaptic › Seat Audit");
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

  it("keeps project ownership and the decision target explicit while new requests arrive", () => {
    const other = makeThreadShell("thread-ville", {
      projectId: "proj-2",
      title: "Ship Synaptic",
      worktreePath: null,
      pendingOperatorActions: [pending("question", "req-ville", "Local first?", at(5))],
      pendingOperatorActionCount: 1,
    });
    const seed = (threads: ReadonlyArray<WireOrchestrationV2ThreadShell>) =>
      useCockpitStore.setState({
        activeLens: "triage",
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: {
            "proj-1": makeProject({ title: "Hobotnica" }),
            "proj-2": makeProject({ id: "proj-2", title: "Ville" }),
          },
          threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
      });
    seed([ROOT, other]);
    render();

    const count = container.querySelector("[data-triage-pending]");
    expect(count?.textContent).toBe("3 pending");
    expect(container.querySelector("[data-triage-projects]")?.textContent).toBe(
      "across 2 projects",
    );
    // Identical thread titles stay distinguishable by their project segment.
    const trails = cards().map(
      (card) => card.querySelector("[data-owner-trail]")?.getAttribute("data-owner-trail") ?? "",
    );
    expect(trails).toEqual([
      "Hobotnica › Ship Synaptic",
      "Hobotnica › Ship Synaptic",
      "Ville › Ship Synaptic",
    ]);

    press("3");
    expect(selectedText()).toContain("Local first?");
    expect(selectedText()).toContain("Current");
    expect(cards().filter((card) => card.textContent?.includes("Current"))).toHaveLength(1);
    const target = () => stage()?.querySelector("[data-triage-target]");
    expect(target()?.getAttribute("data-triage-target")).toBe("thread-ville");
    expect(target()?.textContent).toBe("Decides forVille › Ship Synaptic");

    // An older request arriving ahead in the queue never moves the item being acted on.
    const earlier = makeThreadShell("thread-early", {
      title: "Hotfix",
      worktreePath: null,
      pendingOperatorActions: [pending("approval", "req-early", "Run git push", at(0))],
      pendingOperatorActionCount: 1,
    });
    act(() => seed([earlier, ROOT, other]));
    expect(count?.isConnected ? count.textContent : "").toBe("4 pending");
    expect(selectedText()).toContain("Local first?");
    expect(target()?.getAttribute("data-triage-target")).toBe("thread-ville");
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

    await hydrate();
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

  it("batches only identical commands for one click and lists differing ones for review", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([
      codexItem("req-a", "vp test run"),
      codexItem("req-b", "vp test run"),
      codexItem("req-c", "vp test run"),
      codexItem("req-warned", "vp test run", {
        options: [{ decision: "accept", label: "Approve", warning: "Touches main" }],
      }),
      codexItem("req-hooks", "vp test run", {
        pushHooks: { branch: "main", files: [], commands: [] },
      }),
      codexItem("req-fix", "pnpm lint --fix"),
      codexItem("req-rm", "pnpm lint && rm -rf ~"),
    ]);
    render();
    expect(container.querySelector('[aria-label="Batch strikes"]')).toBeNull();

    await hydrate();
    const batch = container.querySelector('[data-batch-prefix="vp test"]');
    expect(batch?.textContent).toContain("▣ 3× EXEC · IDENTICAL");
    expect(batch?.querySelector(".syn-triage-cmd")?.textContent).toBe("vp test run\ncwd /repo");
    expect(batch?.textContent).toContain("main checkout");
    const strike = batch?.querySelector<HTMLButtonElement>("[data-batch-strike]");
    expect(strike?.textContent).toBe("APPROVE 3");

    // `pnpm lint` commands share a prefix but differ: every full command is listed for review,
    // and nothing in the group strikes in one click.
    const review = container.querySelector('[data-discovery-prefix="pnpm lint"]');
    expect(review?.textContent).toContain("◇ 2 SIMILAR · pnpm lint … · 2 DISTINCT");
    expect(
      [...(review?.querySelectorAll(".syn-triage-cmd") ?? [])].map((cmd) => cmd.textContent),
    ).toEqual(["pnpm lint --fix\ncwd /repo", "pnpm lint && rm -rf ~\ncwd /repo"]);
    expect(review?.textContent).toContain("Ship Synaptic · main checkout");
    expect(review?.querySelector("[data-batch-strike]")).toBeNull();
    expect(container.querySelector('[data-batch-command^="pnpm lint"]')).toBeNull();

    act(() => strike?.click());
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-a", "accept"],
      ["runtime-request.respond", "thread-1", "req-b", "accept"],
      ["runtime-request.respond", "thread-1", "req-c", "accept"],
    ]);

    // Approving a reviewed command takes an explicit selection.
    dispatchCommand.mockClear();
    act(() =>
      review
        ?.querySelector<HTMLButtonElement>('[data-discovery-request="req-fix"] [role="checkbox"]')
        ?.click(),
    );
    const bar = container.querySelector("[data-selection-strike]");
    expect(bar?.textContent).toContain("▣ 1 SELECTED");
    act(() => findButtonByText(bar!, "APPROVE 1")?.click());
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-fix", "accept"],
    ]);
  });

  it("dispatches once when A is pressed twice before React commits", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([approvalItem("req-a", "vp test run")]);
    render();
    await hydrate();
    act(() => {
      for (let index = 0; index < 2; index += 1) {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }),
        );
      }
    });
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-a", "accept"],
    ]);
  });

  it("asks for a second confirmation before approving a batch larger than five", async () => {
    const { dispatchCommand, hydrate } = seedApprovals(
      Array.from({ length: 6 }, (_, index) => codexItem(`req-${index}`, "vp test run")),
    );
    render();
    await hydrate();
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

  it("binds an armed batch confirmation to the exact approvals it was armed on", async () => {
    const six = (prefix: string, command: string) =>
      Array.from({ length: 6 }, (_, index) => codexItem(`${prefix}-${index}`, command));
    const { dispatchCommand, hydrate, replace } = seedApprovals(six("req", "vp test run"));
    render();
    await hydrate();
    const strike = () => container.querySelector<HTMLButtonElement>("[data-batch-strike]");
    const arm = () => {
      act(() => strike()?.click());
      expect(strike()?.textContent).toBe("CONFIRM APPROVE 6");
    };

    // Six other requests with the same command and count replace the armed set.
    arm();
    await replace(six("new", "vp test run"));
    expect(strike()?.textContent).toBe("APPROVE 6");
    act(() => strike()?.click());
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(strike()?.textContent).toBe("CONFIRM APPROVE 6");

    // The same request ids now carry a different command under the same prefix.
    await replace(six("new", "vp test run --update"));
    expect(strike()?.getAttribute("data-batch-strike")).toBe("vp test run --update\ncwd /repo");
    expect(strike()?.textContent).toBe("APPROVE 6");
    act(() => strike()?.click());
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();

    // Switching the filter disarms, even when switching straight back.
    const tab = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((candidate) =>
        candidate.textContent?.startsWith(label),
      );
    act(() => tab("Approvals")?.click());
    act(() => tab("All")?.click());
    expect(strike()?.textContent).toBe("APPROVE 6");
    act(() => strike()?.click());
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();

    // A different deck destination disarms too.
    expect(strike()?.textContent).toBe("CONFIRM APPROVE 6");
    act(() => useCockpitStore.setState({ activeThreadId: "thread-other" }));
    expect(strike()?.textContent).toBe("APPROVE 6");
    act(() => useCockpitStore.setState({ activeThreadId: "thread-1" }));
    expect(strike()?.textContent).toBe("APPROVE 6");

    arm();
    act(() => strike()?.click());
    await flush();
    expect(new Set(responses(dispatchCommand).map(([, , requestId]) => requestId))).toEqual(
      new Set(["new-0", "new-1", "new-2", "new-3", "new-4", "new-5"]),
    );
  });

  it("toggles batch selection with X and only approves the safe selected items", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-simple", "pnpm lint"),
      approvalItem("req-full", "git push", { fullAccessOverride: "provider_check" }),
    ]);
    render();
    await hydrate();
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

  it("refuses A for a loaded request the palette would not approve inline", async () => {
    const item = approvalItem("req-tool", "open calendar", { requestKind: "permission" });
    const { dispatchCommand, hydrate } = seedApprovals([item]);
    render();
    await hydrate();
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(stage()?.textContent).toContain("This kind of request needs a full review");
    press("d");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-tool", "decline"],
    ]);
  });

  describe("across root threads", () => {
    const first = approvalItem("req-1", "vp test run");
    const second = approvalItem("req-2", "pnpm lint", { threadId: "thread-2" });
    const rootOf = (
      threadId: string,
      item: WireOrchestrationV2ApprovalRequestTurnItem,
      m: number,
    ) =>
      makeThreadShell(threadId, {
        worktreePath: null,
        pendingOperatorActions: [pending("approval", item.requestId, item.prompt!, at(m))],
        pendingOperatorActionCount: 1,
        pendingRuntimeRequest: { id: item.requestId, kind: "command", createdAt: T0 },
      });
    const load = async (
      threadId: string,
      item: WireOrchestrationV2ApprovalRequestTurnItem,
    ): Promise<void> => {
      const projection = approvalProjection([item]);
      act(() => {
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: { ...projection, thread: { ...projection.thread, id: threadId } },
          },
        }));
      });
      await settleDeck();
    };
    const checks = () =>
      [...container.querySelectorAll('.syn-triage-list [role="checkbox"]')].map((check) =>
        check.getAttribute("aria-checked"),
      );
    const bar = () => container.querySelector("[data-selection-strike]")!;

    /** Checks both roots: the first before its details load, the second after. */
    async function checkBothRoots(
      getTurnItem: ReturnType<typeof useCockpitStore.getState>["getTurnItem"],
    ) {
      const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
      seedShell([rootOf("thread-1", first, 0), rootOf("thread-2", second, 1)]);
      useCockpitStore.setState({ dispatchCommand, getTurnItem });
      render();
      press("x");
      await load("thread-1", first);
      expect(checks()).toEqual(["true", "false"]);

      press("j");
      expect(useCockpitStore.getState().activeThread.threadId).toBe("thread-2");
      expect(useCockpitStore.getState().activeThread.projection).toBeNull();
      expect(checks()).toEqual(["true", "false"]);
      await load("thread-2", second);
      press("x");
      expect(checks()).toEqual(["true", "true"]);
      expect(bar().textContent).toContain("▣ 2 SELECTED");
      expect(bar().textContent).not.toContain("held for the deck");
      return dispatchCommand;
    }

    it("keeps checks while roots load and unload and approves them together", async () => {
      const getTurnItem = vi.fn().mockResolvedValue({ item: first });
      const dispatchCommand = await checkBothRoots(getTurnItem);
      act(() => findButtonByText(bar(), "APPROVE 2")?.click());
      await flush();
      // Only the unloaded root needs a fresh read.
      expect(getTurnItem.mock.calls).toEqual([["thread-1", "item-req-1"]]);
      expect(responses(dispatchCommand)).toEqual([
        ["runtime-request.respond", "thread-1", "req-1", "accept"],
        ["runtime-request.respond", "thread-2", "req-2", "accept"],
      ]);
      expect(checks()).toEqual(["false", "false"]);
    });

    it("approves nothing when the unloaded root's request changed underneath", async () => {
      const dispatchCommand = await checkBothRoots(
        vi.fn().mockResolvedValue({ item: { ...first, prompt: "rm -rf build" } }),
      );
      act(() => findButtonByText(bar(), "APPROVE 2")?.click());
      await flush();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(stage()?.textContent).toContain("no longer pending or changed");
      expect(checks()).toEqual(["false", "true"]);
    });

    it("approves nothing when the shell withdraws the request during the fresh read", async () => {
      const read = Promise.withResolvers<{ item: typeof first }>();
      const dispatchCommand = await checkBothRoots(vi.fn().mockReturnValue(read.promise));
      act(() => findButtonByText(bar(), "APPROVE 2")?.click());
      // The turn item still reads as waiting and the row still lists it, but nothing is pending.
      act(() =>
        useCockpitStore.setState(({ shell }) => ({
          shell: {
            ...shell,
            threadsById: {
              ...shell.threadsById,
              "thread-1": { ...shell.threadsById["thread-1"]!, pendingRuntimeRequest: null },
            },
          },
        })),
      );
      read.resolve({ item: first });
      await flushMicrotasks();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(stage()?.textContent).toContain("no longer pending or changed");
    });

    it("refuses a root whose details reloaded with another command during the fresh read", async () => {
      const read = Promise.withResolvers<{ item: typeof first }>();
      const dispatchCommand = await checkBothRoots(vi.fn().mockReturnValue(read.promise));
      act(() => findButtonByText(bar(), "APPROVE 2")?.click());
      await load("thread-1", { ...first, prompt: "rm -rf build" });
      read.resolve({ item: first });
      await flushMicrotasks();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(stage()?.textContent).toContain("no longer pending or changed");
    });

    it("reads and dispatches once when the same strike lands twice before React commits", async () => {
      const getTurnItem = vi.fn().mockResolvedValue({ item: first });
      const dispatchCommand = await checkBothRoots(getTurnItem);
      const approve = findButtonByText(bar(), "APPROVE 2")!;
      act(() => {
        approve.click();
        approve.click();
      });
      await flushMicrotasks();
      expect(getTurnItem).toHaveBeenCalledTimes(1);
      expect(responses(dispatchCommand)).toEqual([
        ["runtime-request.respond", "thread-1", "req-1", "accept"],
        ["runtime-request.respond", "thread-2", "req-2", "accept"],
      ]);
    });

    it("lets the deck decide a retained review that a parent projection mirrors", async () => {
      trayMode.real = true;
      const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
      const child = makeChildShell("child-1", {
        runtimeMode: "approval-required",
        pendingOperatorActions: [pending("approval", "req-1", first.prompt!, at(0))],
        pendingOperatorActionCount: 1,
        pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
      });
      const item = { ...first, threadId: "child-1" };
      seedShell([makeThreadShell("thread-1", { worktreePath: null }), child]);
      useCockpitStore.setState({
        dispatchCommand,
        getTurnItem: vi.fn().mockResolvedValue({ item }),
      });
      render();
      await load("child-1", item);
      // The root loads next and mirrors the child's item without its runtime request.
      act(() => {
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: makeProjection("thread-1", { turnItems: [item] }),
          },
        }));
      });
      await settleDeck();
      const approve = container.querySelector<HTMLButtonElement>(
        '[data-needs-you-card] [data-variant="approve"]',
      )!;
      act(() => approve.click());
      await flushMicrotasks();
      expect(container.textContent).not.toContain("no longer pending or changed");
      expect(responses(dispatchCommand)).toEqual([
        ["runtime-request.respond", "child-1", "req-1", "accept"],
      ]);
    });

    const setWarming = (warming: boolean) =>
      useCockpitStore.setState(({ activeThread: { warming: _warming, ...activeThread } }) => ({
        activeThread: {
          ...activeThread,
          synchronized: !warming,
          ...(warming ? { warming } : {}),
        },
      }));
    const SYNCING = "still syncing";

    it("refuses a whole selection while one of its roots is catching up", async () => {
      const getTurnItem = vi.fn().mockResolvedValue({ item: first });
      const dispatchCommand = await checkBothRoots(getTurnItem);
      const strikes = () => ["APPROVE 2", "DENY 2"].map((label) => findButtonByText(bar(), label)!);
      expect(strikes().map((strike) => strike.disabled)).toEqual([false, false]);

      // A click can land after the store changes and before React repaints.
      const stale = strikes();
      act(() => {
        setWarming(true);
        for (const strike of stale) strike.click();
      });
      await flushMicrotasks();
      expect(strikes().map((strike) => strike.disabled)).toEqual([true, true]);
      press("a");
      press("d");
      await flushMicrotasks();
      expect(stage()?.textContent).toContain(SYNCING);
      expect(getTurnItem).not.toHaveBeenCalled();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(checks()).toEqual(["true", "true"]);

      act(() => setWarming(false));
      act(() => findButtonByText(bar(), "APPROVE 2")!.click());
      await flushMicrotasks();
      expect(responses(dispatchCommand)).toHaveLength(2);
    });

    it("refuses the selection when a root starts catching up during the fresh read", async () => {
      const read = Promise.withResolvers<{ item: typeof first }>();
      const dispatchCommand = await checkBothRoots(vi.fn().mockReturnValue(read.promise));
      act(() => findButtonByText(bar(), "APPROVE 2")!.click());
      act(() => setWarming(true));
      read.resolve({ item: first });
      await flushMicrotasks();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(stage()?.textContent).toContain(SYNCING);
      expect(checks()).toEqual(["true", "true"]);
    });

    it("refuses a child's strike from the keyboard and the deck while its root catches up", async () => {
      trayMode.real = true;
      const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
      const item = { ...first, threadId: "child-1" };
      seedShell([
        makeThreadShell("thread-1", { worktreePath: null }),
        makeChildShell("child-1", {
          runtimeMode: "approval-required",
          pendingOperatorActions: [pending("approval", "req-1", first.prompt!, at(0))],
          pendingOperatorActionCount: 1,
          pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
        }),
      ]);
      useCockpitStore.setState({
        dispatchCommand,
        getTurnItem: vi.fn().mockResolvedValue({ item }),
      });
      render();
      await load("child-1", item);
      await load("thread-1", first);
      act(() => setWarming(true));
      const deckButtons = () => [
        ...container.querySelectorAll<HTMLButtonElement>(".hud-strike-actions button"),
      ];
      expect(deckButtons().length).toBeGreaterThan(0);
      expect(deckButtons().every((button) => button.disabled)).toBe(true);
      press("a");
      press("d");
      await flushMicrotasks();
      expect(stage()?.textContent).toContain(SYNCING);
      expect(dispatchCommand).not.toHaveBeenCalled();
    });

    it("approves nothing and keeps the checks when the fresh read fails", async () => {
      const dispatchCommand = await checkBothRoots(
        vi.fn().mockRejectedValue(new Error("Socket closed")),
      );
      act(() => findButtonByText(bar(), "APPROVE 2")?.click());
      await flush();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(stage()?.textContent).toContain("Socket closed");
      expect(checks()).toEqual(["true", "true"]);
    });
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
        hung: seat("hung", NOW - 6 * 60_000),
        tests: {
          ...seat("tests", NOW - 8 * 60_000),
          phase: "tool_running",
          activeToolName: "command_execution",
        },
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
    expect(stalledCard?.textContent).toContain("6m");

    press("3");
    const card = container.querySelector('[aria-label="Flatline seat"]');
    expect(card?.textContent).toContain("FLATLINE 6m");
    expect(card?.querySelector('svg[data-stalled="true"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Resolution deck"]')).toBeNull();

    // Lowercase k still navigates; recovery keys need Shift.
    press("k");
    expect(selectedText()).toContain("Which layout?");
    expect(stopSubagent).not.toHaveBeenCalled();
    press("3");
    // Caps Lock reports `K` without Shift: that is navigation, never Stop.
    press("K");
    expect(selectedText()).toContain("Which layout?");
    expect(stopSubagent).not.toHaveBeenCalled();
    press("3");

    press("S", window, { shiftKey: true });
    await flush();
    expect(dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: "hung",
        text: "status?",
        dispatchMode: { type: "steer_active", targetRunId: "child-run-1" },
      }),
    );

    press("R", window, { shiftKey: true });
    await flush();
    expect(dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: "hung",
        text: "Continue the task from where you stopped.",
      }),
    );

    // A held Shift+K auto-repeats; only the physical press stops the seat.
    press("K", window, { shiftKey: true, repeat: true });
    await flush();
    expect(stopSubagent).not.toHaveBeenCalled();
    press("K", window, { shiftKey: true });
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

  it("keeps the real Needs You deck and the queue on the same request before A strikes", async () => {
    trayMode.real = true;
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-a", "vp test run a.test.ts"),
      approvalItem("req-b", "vp test run b.test.ts"),
    ]);
    render();
    await hydrate();
    const deckCards = () => [
      ...container.querySelectorAll<HTMLElement>(
        '[aria-label="Resolution deck"] [data-needs-you-card]',
      ),
    ];
    const deckButton = (label: string) =>
      [
        ...container.querySelectorAll<HTMLButtonElement>('[aria-label="Resolution deck"] button'),
      ].find(
        (button) => button.getAttribute("aria-label") === label || button.textContent === label,
      );
    expect(selectedText()).toContain("vp test run a.test.ts");
    expect(deckCards().map((card) => card.getAttribute("data-request-id"))).toEqual(["req-a"]);

    // Stepping the deck moves the queue selection with it, so A approves what is on screen.
    act(() => deckButton("Next pending action")?.click());
    expect(deckCards().map((card) => card.getAttribute("data-request-id"))).toEqual(["req-b"]);
    expect(selectedText()).toContain("vp test run b.test.ts");
    press("a");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-b", "accept"],
    ]);

    // Selecting a queue row forces the deck onto that exact card.
    dispatchCommand.mockClear();
    press("1");
    expect(deckCards().map((card) => card.getAttribute("data-request-id"))).toEqual(["req-a"]);

    // A collapsed deck, or one showing every card at once, never takes a one-key strike.
    act(() => container.querySelector<HTMLButtonElement>("[data-tray-collapse]")?.click());
    expect(deckCards()).toHaveLength(0);
    press("a");
    press("d");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(stage()?.textContent).toContain("A and D strike only while the deck below shows");
    act(() => container.querySelector<HTMLButtonElement>("[data-tray-collapse]")?.click());
    act(() => deckButton("Show all")?.click());
    expect(deckCards()).toHaveLength(2);
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();

    // Selecting another row returns the deck to that single card.
    press("2");
    expect(deckCards().map((card) => card.getAttribute("data-request-id"))).toEqual(["req-b"]);
    press("a");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-b", "accept"],
    ]);
  });

  it("suspends every triage shortcut while a popover, menu or overlay is on top", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-a", "vp test run a.test.ts"),
    ]);
    act(() =>
      root.render(
        <>
          <SynapticTopbar />
          <SynapticDock onStartDraft={vi.fn()} onToggleNav={vi.fn()} navOpen={false} />
          <AttentionTriageView />
        </>,
      ),
    );
    await hydrate();
    const runtime = () =>
      container.querySelector<HTMLButtonElement>('[data-slot="synaptic-runtime-trigger"]');

    // Runtime status popover: focus stays on its trigger, outside any dialog.
    act(() => runtime()?.click());
    expect(container.querySelector('[data-slot="synaptic-runtime-popover"]')).not.toBeNull();
    runtime()?.focus();
    press("a", runtime()!);
    press("j");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    act(() => runtime()?.click());

    const fan = container.querySelector<HTMLButtonElement>('[data-fan-trigger="true"]')!;
    await act(async () => {
      fan.click();
      await import("./SynapticCommandFan.tsx");
    });
    expect(container.querySelector("[data-fan-open]")).not.toBeNull();
    press("a");
    press("d");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    act(() => fan.click());

    // Workspace context menu, from the shared context menu store.
    act(() =>
      openContextMenu(8, 8, {
        kind: "workspace",
        target: null,
        isDesktopSidebarCollapsed: false,
        onStartDraft: () => undefined,
      }),
    );
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    act(() => closeContextMenu());

    // A local menu trigger left open, and the navigation overlay.
    const trigger = document.createElement("button");
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "true");
    document.body.appendChild(trigger);
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    trigger.remove();
    act(() => useCockpitStore.setState({ navOverlayOpen: true }));
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    act(() => useCockpitStore.setState({ navOverlayOpen: false }));

    press("a");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-a", "accept"],
    ]);
  });

  it("ignores auto-repeat from a held A or D", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-a", "vp test run a.test.ts"),
    ]);
    render();
    await hydrate();
    for (const key of ["a", "d", "x"]) {
      press(key, window, { repeat: true });
    }
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(container.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe(
      "false",
    );

    press("a");
    await flush();
    for (let index = 0; index < 3; index += 1) press("a", window, { repeat: true });
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-a", "accept"],
    ]);
  });

  it.each(["projection", "shell"] as const)(
    "never substitutes the next real tray card when %s resolves first",
    async (first) => {
      trayMode.real = true;
      const initial = approvalItem("req-a", "vp test run a");
      const next = approvalItem("req-b", "vp test run b");
      const { dispatchCommand, hydrate } = seedApprovals([initial, next]);
      render();
      await hydrate();
      const card = () => container.querySelector<HTMLElement>("[data-needs-you-card]");
      const approve = () => card()?.querySelector<HTMLButtonElement>('[data-variant="approve"]');
      expect(card()?.dataset.requestId).toBe("req-a");
      const stale = approve()!;
      expect(stale).toBeDefined();
      const resolveProjection = () =>
        useCockpitStore.setState((s) => ({
          activeThread: {
            ...s.activeThread,
            projection: {
              ...approvalProjection([next]),
              turnItems: [{ ...initial, status: "completed" as const }, next],
            },
          },
        }));
      const resolveShell = () =>
        useCockpitStore.setState((s) => ({
          shell: { ...s.shell, threadsById: { "thread-1": approvalRoot([next]) } },
        }));
      act(() => {
        (first === "projection" ? resolveProjection : resolveShell)();
        stale.click();
      });
      await settleDeck();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(card()).toBeNull();
      press("a");
      press("d");
      act(() => {
        (first === "projection" ? resolveShell : resolveProjection)();
      });
      await settleDeck();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(card()).toBeNull();
      press("1");
      await settleDeck();
      expect(card()?.dataset.requestId).toBe("req-b");
      act(() => approve()!.click());
      await flush();
      expect(responses(dispatchCommand)).toEqual([
        ["runtime-request.respond", "thread-1", "req-b", "accept"],
      ]);
    },
  );

  it("withholds decisions until deliberate reselection if a named focus target has already left", async () => {
    trayMode.real = true;
    const { dispatchCommand, hydrate } = seedApprovals([approvalItem("new", "vp test")]);
    useCockpitStore.setState((s) => ({
      activeThreadId: "thread-1",
      activeThread: { ...s.activeThread, threadId: "thread-1" },
    }));
    useCockpitStore.getState().requestFocusNeedsYou({
      requestId: "removed",
      sourceAction: { threadId: "thread-1", kind: "approval" },
    });
    render();
    await hydrate();
    expect(selectedText()).toBe("");
    expect(container.querySelector("[data-needs-you-card]")).toBeNull();
    for (const [key, code] of [
      ["а", "KeyA"],
      ["д", "KeyD"],
      ["a", "KeyA"],
      ["d", "KeyD"],
    ] as const)
      press(key, window, { code });
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    press("1");
    await settleDeck();
    press("а", window, { code: "KeyA" });
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "new", "accept"],
    ]);
  });

  it("drops an unhydrated denial check on a same-ID summary or creation change", async () => {
    const root1 = approvalRoot([approvalItem("a", "test A")]);
    const sibling = (summary: string, createdAt: string) =>
      makeThreadShell("other", {
        pendingOperatorActions: [pending("approval", "other-req", summary, createdAt)],
        pendingOperatorActionCount: 1,
      });
    const dispatchCommand = vi.fn();
    seedShell([root1, sibling("test B", at(3))]);
    useCockpitStore.setState({ dispatchCommand });
    render();
    const mark = () =>
      container.querySelectorAll<HTMLElement>('.syn-triage-list [role="checkbox"]')[1]!;
    for (const next of [sibling("test C", at(3)), sibling("test C", at(4))]) {
      act(() => mark().click());
      expect(mark().getAttribute("aria-checked")).toBe("true");
      const deny = container.querySelector<HTMLButtonElement>(
        '[data-selection-strike] [data-variant="deny"]',
      )!;
      act(() => {
        seedShell([root1, next]);
        deny.click();
      });
      await flush();
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(mark().getAttribute("aria-checked")).toBe("false");
    }
  });

  it("disarms six identical commands when a noncurrent item's ID or options change", async () => {
    const rows = Array.from({ length: 6 }, (_, i) => codexItem("request-" + i, "vp test run"));
    const { dispatchCommand, hydrate, replace } = seedApprovals(rows);
    render();
    await hydrate();
    const batch = () => container.querySelector<HTMLButtonElement>("[data-batch-strike]")!;
    act(() => batch().click());
    for (const update of [
      { id: "new-item" },
      {
        id: "new-item",
        options: [
          { decision: "accept" as const, label: "Accept once" },
          { decision: "decline" as const, label: "Deny" },
        ],
      },
    ]) {
      expect(batch().textContent).toContain("CONFIRM");
      await replace(rows.map((row, i) => (i === 4 ? { ...row, ...update } : row)));
      expect(batch().textContent).toBe("APPROVE 6");
      act(() => batch().click());
      expect(dispatchCommand).not.toHaveBeenCalled();
    }
  });

  it("opens on the exact request a focus jump names and says when it already resolved", () => {
    seedShell([ROOT, SEAT]);
    act(() =>
      useCockpitStore.getState().requestFocusNeedsYou({
        requestId: "req-question",
        sourceAction: { threadId: "thread-1", kind: "question" },
      }),
    );
    render();
    expect(selectedText()).toContain("Which layout?");
    expect(useCockpitStore.getState().focusNeedsYouTarget.requestId).toBe("req-question");

    // A jump that arrives while Triage is open selects its row, widening the filter if needed.
    act(() => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')][1]?.click();
    });
    act(() =>
      useCockpitStore.getState().requestFocusNeedsYou({
        requestId: "req-secret",
        childKey: "child-1",
        sourceAction: { threadId: "child-1", kind: "secret" },
      }),
    );
    expect(selectedText()).toContain("Provide GITHUB_TOKEN");
    expect(
      container.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("data-category"),
    ).toBe("all");

    act(() => root.render(<></>));
    act(() =>
      useCockpitStore.getState().requestFocusNeedsYou({
        requestId: "req-gone",
        sourceAction: { threadId: "thread-1", kind: "approval" },
      }),
    );
    render();
    expect(selectedText()).toBe("");
    expect(stage()?.textContent).toContain("The request you opened was already resolved.");
  });

  it("scrolls a focus jump's committed card into view once, even when the filter widens", () => {
    const scrolled: string[] = [];
    // jsdom has no layout, so it does not define scrollIntoView.
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value(this: HTMLElement) {
        scrolled.push(this.textContent ?? "");
      },
    });
    onTestFinished(() => {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    });
    const questions = Array.from({ length: 20 }, (_, index) =>
      makeThreadShell(`thread-${index}`, {
        pendingOperatorActionCount: 1,
        pendingOperatorActions: [
          pending(
            index === 19 ? "secret" : "question",
            `req-${index}`,
            `Ask ${index}`,
            `2026-11-27T10:${10 + index}:00.000Z`,
          ),
        ],
      }),
    );
    seedShell(questions);
    render();
    act(() => findButtonByText(container, "Questions (19)")!.click());
    scrolled.length = 0;

    act(() =>
      useCockpitStore.getState().requestFocusNeedsYou({
        requestId: "req-19",
        sourceAction: { threadId: "thread-19", kind: "secret" },
      }),
    );
    expect(selectedText()).toContain("Ask 19");
    expect(cards()).toHaveLength(20);
    expect(scrolled.length).toBeGreaterThan(0);
    expect(scrolled.every((text) => text.includes("Ask 19"))).toBe(true);

    // Unrelated queue updates leave the operator's reading position alone.
    scrolled.length = 0;
    act(() => seedShell([...questions, makeThreadShell("quiet")]));
    expect(selectedText()).toContain("Ask 19");
    expect(scrolled).toEqual([]);
  });

  it("fails a stalled-seat steer closed when the child run already settled", async () => {
    const NOW = T0_MS + 30 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    seedShell([ROOT, makeChildShell("hung", { title: "Seat hung", activeRunId: null })]);
    useCockpitStore.setState({
      dispatchCommand,
      subagentTelemetryByKey: {
        hung: makeTelemetryEntry({
          key: "hung",
          subagentId: "sub-hung",
          owningThreadId: "thread-1",
          childThreadId: "hung",
          title: "Seat hung",
          lastTurnActivityAtMs: NOW - 6 * 60_000,
        }),
      },
    });
    render();
    press("3");
    expect(container.querySelector('[aria-label="Flatline seat"]')).not.toBeNull();

    // Telemetry still reads running, but the child shell has no live run to steer.
    press("S", window, { shiftKey: true });
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(stage()?.textContent).toContain("Seat hung has no live run to steer.");

    // Only the explicit Resume may launch a new run.
    press("R", window, { shiftKey: true });
    await flush();
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "hung",
        dispatchMode: { type: "start_immediately" },
      }),
    );
  });

  it("switches triage copy to Serbian while mounted without touching requests, keys or agent text", async () => {
    const NOW = T0_MS + 30 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    seedShell([ROOT, makeChildShell("hung", { title: "Seat hung", activeRunId: null })]);
    useCockpitStore.setState({
      dispatchCommand,
      subagentTelemetryByKey: {
        hung: makeTelemetryEntry({
          key: "hung",
          subagentId: "sub-hung",
          owningThreadId: "thread-1",
          childThreadId: "hung",
          title: "Seat hung",
          lastTurnActivityAtMs: NOW - 6 * 60_000,
        }),
      },
    });
    render();
    press("3");
    press("S", window, { shiftKey: true });
    await flush();
    const notice = () => container.querySelector(".syn-triage-notice")?.textContent;
    expect(notice()).toBe("Seat hung has no live run to steer. Use Resume to start a new turn.");

    await act(() => setLanguage("sr-Cyrl"));
    expect(notice()).toBe(
      "Место Seat hung нема активно извршавање за усмеравање. Употребите „Настави рад” за нови потез.",
    );
    expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
      "Све (3)",
      "Одобрења (1)",
      "Тајне (0)",
      "Питања (1)",
      "Паузирано (0)",
      "Заглављено (1)",
    ]);
    expect(cards().map((card) => card.querySelector(".syn-triage-pill")?.textContent)).toEqual([
      "ОДОБРЕЊЕ ИЗВРШАВАЊА",
      "ПИТАЊЕ ЗА ОПЕРАТЕРА",
      "РАВНА ЛИНИЈА",
    ]);
    expect(cards()[0]?.textContent).toContain("Run pnpm install");
    expect(cards()[2]?.textContent).toContain("6м");
    const stalledStage = container.querySelector(".syn-triage-stage")?.textContent;
    expect(stalledStage).toContain("6м без активности");
    expect(stalledStage).toContain("РАВНА ЛИНИЈА 6м");
    expect(container.querySelector(".syn-triage-footer")?.textContent).toBe(
      "J/K Кретање · 1-9 Скок · Esc НазадA Одобри · D Одбиј · X Изабери · ⇧S Усмери · ⇧K Заустави · ⇧R Настави рад",
    );
    expect(container.querySelector('[data-recovery="steer"]')?.textContent).toBe(
      "SУсмери „status?”",
    );

    press("R", window, { shiftKey: true });
    await flush();
    expect(dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: "hung",
        text: "Continue the task from where you stopped.",
      }),
    );
    expect(notice()).toBe("Рад места Seat hung је настављен.");

    press("1");
    const metric = (name: string) =>
      container.querySelector(`[data-triage-metric="${name}"]`)?.textContent ?? "";
    expect(metric("scope")).toContain("Опсег");
    expect(metric("scope")).toContain("ГЛАВНА РАДНА КОПИЈА");
    expect(metric("scope")).toContain("Главна радна копија пројекта");
    expect(metric("origin")).toContain("КОРЕНСКИ ОРКЕСТРАТОР");
    expect(metric("origin")).toContain("Ship Synaptic");
    expect(
      [...container.querySelectorAll('[data-triage-metric="policy"] .syn-triage-pill')].map(
        (seal) => seal.textContent,
      ),
    ).toEqual(["АГЕНТ БЛОКИРАН ДО ОДЛУКЕ", "РЕЖИМ: FULL-ACCESS", "РАДИ У ГЛАВНОЈ РАДНОЈ КОПИЈИ"]);
    expect(metric("policy")).toContain("НАДЗИРАНА КАПИЈА");
    expect(metric("policy")).toContain("Режим извршавања: full-access.");

    await act(() => setLanguage("en"));
    expect(container.querySelector('[role="tab"]')?.textContent).toBe("All (3)");
    expect(metric("scope")).toContain("Scope");
    expect(metric("scope")).toContain("MAIN CHECKOUT");
    expect(metric("policy")).toContain("SUPERVISED GATE");
  });

  it("relabels batch strikes in Serbian while mounted without touching commands", async () => {
    const { hydrate } = seedApprovals([
      codexItem("req-a", "vp test run"),
      codexItem("req-b", "vp test run"),
      codexItem("req-fix", "pnpm lint --fix"),
      codexItem("req-rm", "pnpm lint && rm -rf ~"),
    ]);
    render();
    await hydrate();
    const label = (selector: string) =>
      container.querySelector(`${selector} .syn-triage-batch-label`)?.textContent;
    expect(label('[data-batch-prefix="vp test"]')).toBe("▣ 2× EXEC · IDENTICAL");

    await act(() => setLanguage("sr-Cyrl"));
    expect(label('[data-batch-prefix="vp test"]')).toBe("▣ 2× ИЗВРШАВАЊЕ · ИДЕНТИЧНО");
    expect(label('[data-discovery-prefix="pnpm lint"]')).toBe(
      "◇ СЛИЧНО: 2 · pnpm lint … · РАЗЛИЧИТО: 2",
    );
    expect(
      [...container.querySelectorAll(".syn-triage-batches .syn-triage-cmd")].map(
        (cmd) => cmd.textContent,
      ),
    ).toEqual([
      "pnpm lint --fix\ncwd /repo",
      "pnpm lint && rm -rf ~\ncwd /repo",
      "vp test run\ncwd /repo",
    ]);

    await act(() => setLanguage("en"));
    expect(label('[data-discovery-prefix="pnpm lint"]')).toBe(
      "◇ 2 SIMILAR · pnpm lint … · 2 DISTINCT",
    );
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
  it("blocks successor keyboard and click authorization after external removal across projects, filters and refreshed IDs", async () => {
    trayMode.real = true;
    const hobItem = approvalItem("req-hob", "Run pnpm install", { threadId: "thread-1" });
    const villeItem = approvalItem("req-ville", "Run pnpm install", { threadId: "thread-2" });
    const hobThread = makeThreadShell("thread-1", {
      projectId: "proj-1",
      title: "Ship Synaptic",
      worktreePath: null,
      runtimeMode: "approval-required",
      pendingOperatorActions: [pending("approval", "req-hob", "Run pnpm install", at(0))],
      pendingOperatorActionCount: 1,
    });
    const villeThread = makeThreadShell("thread-2", {
      projectId: "proj-2",
      title: "Ship Synaptic",
      worktreePath: null,
      runtimeMode: "approval-required",
      pendingOperatorActions: [pending("approval", "req-ville", "Run pnpm install", at(1))],
      pendingOperatorActionCount: 1,
    });
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    const seedTwo = (
      threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
      projectionThreadId?: string,
      projectionItems?: ReadonlyArray<WireOrchestrationV2ApprovalRequestTurnItem>,
    ) => {
      useCockpitStore.setState((state) => ({
        activeLens: "triage",
        dispatchCommand,
        shell: {
          ...createInitialShellState(),
          synchronized: true,
          projectsById: {
            "proj-1": makeProject({ id: "proj-1", title: "Hobotnica" }),
            "proj-2": makeProject({ id: "proj-2", title: "Ville" }),
          },
          threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
        ...(projectionThreadId === undefined
          ? {}
          : {
              activeThread: {
                ...state.activeThread,
                threadId: projectionThreadId,
                projection: makeProjection(
                  projectionThreadId,
                  {
                    runtimeRequests: (projectionItems ?? []).map((item) => ({
                      id: item.requestId,
                      nodeId: "node-1",
                      providerTurnId: null,
                      nativeRequestRef: null,
                      kind: "command" as const,
                      status: "pending" as const,
                      responseCapability: { type: "live" as const, providerSessionId: "sess-1" },
                      createdAt: T0,
                      resolvedAt: null,
                    })),
                    turnItems: [...(projectionItems ?? [])],
                  },
                  { title: "Ship Synaptic", runtimeMode: "approval-required" },
                ),
              },
            }),
      }));
    };

    seedTwo([hobThread, villeThread]);
    render();
    act(() => seedTwo([hobThread, villeThread], "thread-1", [hobItem]));
    await settleDeck();

    expect(selectedText()).toContain("Hobotnica › Ship Synaptic");
    expect(container.querySelector('[aria-label="Resolution deck"]')).not.toBeNull();
    expect(container.querySelector(".syn-triage-footer")?.getAttribute("data-triage-hint")).toBe(
      "active",
    );

    // External update removes Hobotnica's request; same-title Ville duplicate slides to index 0.
    act(() => seedTwo([villeThread], "thread-1", []));
    expect(container.querySelector('.syn-triage-card[aria-current="true"]')).toBeNull();
    expect(container.querySelector('[aria-label="Resolution deck"]')).toBeNull();
    expect(stage()?.querySelector('[data-triage-replacement="removed"]')).not.toBeNull();
    expect(
      stage()
        ?.querySelector("[data-triage-departed] [data-owner-trail]")
        ?.getAttribute("data-owner-trail"),
    ).toBe("Hobotnica › Ship Synaptic");
    expect(
      stage()
        ?.querySelector("[data-triage-successor] [data-owner-trail]")
        ?.getAttribute("data-owner-trail"),
    ).toBe("Ville › Ship Synaptic");
    expect(container.querySelector(".syn-triage-footer")?.getAttribute("data-triage-hint")).toBe(
      "selection-required",
    );
    expect(useCockpitStore.getState().activeThreadId).toBe("thread-1");

    // Keyboard strikes (Latin and Serbian physical), filter toggles and auto-repeated navigation
    // must not authorize or silently select the successor.
    const aEvent = press("a");
    press("d");
    press("x");
    press("а", window, { code: "KeyA" });
    press("д", window, { code: "KeyD" });
    press("џ", window, { code: "KeyX" });
    press("j", window, { code: "KeyJ", repeat: true });
    await flush();
    expect(aEvent.defaultPrevented).toBe(true);
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(container.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(stage()?.textContent).toContain("Select a request before deciding.");

    const tab = (category: string) =>
      container.querySelector<HTMLButtonElement>(`[role="tab"][data-category="${category}"]`);
    act(() => tab("approval")?.click());
    act(() => tab("all")?.click());
    expect(container.querySelector('.syn-triage-card[aria-current="true"]')).toBeNull();
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();

    // Serbian translation updates detached stage & active hint while preserving dynamic titles.
    await act(() => setLanguage("sr-Cyrl"));
    const srStage = container.querySelector(".syn-triage-stage")?.textContent;
    expect(srStage).toContain("ПОТРЕБАН ИЗБОР");
    expect(srStage).toContain("Hobotnica › Ship Synaptic");
    expect(srStage).toContain("Ville › Ship Synaptic");
    expect(container.querySelector(".syn-triage-footer")?.textContent).toContain(
      "Изаберите захтев пре притиска на A, D, X",
    );
    await act(() => setLanguage("en"));

    // Deliberate selection restores normal navigation, deck hydration and safe shortcuts.
    act(() => container.querySelector<HTMLButtonElement>("[data-triage-select-next]")?.click());
    expect(selectedText()).toContain("Ville › Ship Synaptic");
    expect(container.querySelector(".syn-triage-footer")?.getAttribute("data-triage-hint")).toBe(
      "active",
    );
    act(() => seedTwo([villeThread], "thread-2", [villeItem]));
    await settleDeck();
    press("a");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-2", "req-ville", "accept"],
    ]);

    // A refreshed ID on the same thread (even across an empty-queue tick) also needs deliberate
    // selection before a one-key strike fires.
    dispatchCommand.mockClear();
    const refreshedItem = approvalItem("req-ville-v2", "Run pnpm install", {
      threadId: "thread-2",
    });
    const refreshedThread = makeThreadShell("thread-2", {
      projectId: "proj-2",
      title: "Ship Synaptic",
      worktreePath: null,
      runtimeMode: "approval-required",
      pendingOperatorActions: [pending("approval", "req-ville-v2", "Run pnpm install", at(2))],
      pendingOperatorActionCount: 1,
    });
    act(() => seedTwo([], "thread-2", []));
    act(() => seedTwo([refreshedThread], "thread-2", [refreshedItem]));
    await settleDeck();
    expect(container.querySelector('.syn-triage-card[aria-current="true"]')).toBeNull();
    expect(container.querySelector('[aria-label="Resolution deck"]')).toBeNull();
    press("a");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();

    press("j");
    await settleDeck();
    expect(selectedText()).toContain("Run pnpm install");
    press("a");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-2", "req-ville-v2", "accept"],
    ]);
  });

  it("detaches selection and clears stale batch checks on in-place request replacement", async () => {
    const { dispatchCommand, hydrate, replace } = seedApprovals([
      approvalItem("req-a", "vp test run"),
      approvalItem("req-b", "pnpm lint"),
    ]);
    render();
    await hydrate();

    press("x");
    expect(container.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector("[data-selection-strike]")).not.toBeNull();

    // Same requestId now carries a different command.
    await replace([
      approvalItem("req-a", "vp test run --update"),
      approvalItem("req-b", "pnpm lint"),
    ]);
    expect(stage()?.querySelector('[data-triage-replacement="changed"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Resolution deck"]')).toBeNull();
    expect(container.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(container.querySelector("[data-selection-strike]")).toBeNull();

    press("a");
    press("d");
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();

    // Deliberately reviewing the updated request re-enables one-key strikes.
    act(() => container.querySelector<HTMLButtonElement>("[data-triage-select-next]")?.click());
    await settleDeck();
    expect(selectedText()).toContain("vp test run --update");
    press("a");
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-a", "accept"],
    ]);
  });

  it("blocks stalled-seat recovery shortcuts and clicks when the selected seat is replaced", async () => {
    const NOW = T0_MS + 30 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    const makeSeat = (key: string, minutesAgo: number) =>
      makeTelemetryEntry({
        key,
        subagentId: `sub-${key}`,
        owningThreadId: "thread-1",
        childThreadId: key,
        title: `Seat ${key}`,
        waveId: "run-7:wave-0",
        lastTurnActivityAtMs: NOW - minutesAgo * 60_000,
      });

    seedShell([
      makeThreadShell("thread-1", { title: "Ship Synaptic" }),
      makeChildShell("hung-1", { title: "Seat hung-1", activeRunId: "child-run-1" }),
      makeChildShell("hung-2", { title: "Seat hung-2", activeRunId: "child-run-2" }),
    ]);
    useCockpitStore.setState({
      stopSubagent,
      dispatchCommand,
      subagentTelemetryByKey: {
        "hung-1": makeSeat("hung-1", 8),
        "hung-2": makeSeat("hung-2", 6),
      },
    });
    render();
    expect(selectedText()).toContain("Seat hung-1");
    expect(container.querySelector('[aria-label="Flatline seat"]')).not.toBeNull();

    // External update removes hung-1; hung-2 slides into index 0.
    act(() =>
      useCockpitStore.setState({
        subagentTelemetryByKey: { "hung-2": makeSeat("hung-2", 6) },
      }),
    );
    expect(container.querySelector('[aria-label="Flatline seat"]')).toBeNull();
    expect(container.querySelector('[data-recovery="stop"]')).toBeNull();
    expect(stage()?.querySelector('[data-triage-replacement="removed"]')).not.toBeNull();

    press("S", window, { shiftKey: true, code: "KeyS" });
    press("K", window, { shiftKey: true, code: "KeyK" });
    press("R", window, { shiftKey: true, code: "KeyR" });
    press("К", window, { shiftKey: true, code: "KeyK" });
    await flush();
    expect(stopSubagent).not.toHaveBeenCalled();
    expect(dispatchCommand).not.toHaveBeenCalled();

    // Deliberate selection of hung-2 restores recovery shortcuts.
    press("1", window, { code: "Digit1" });
    expect(selectedText()).toContain("Seat hung-2");
    press("К", window, { shiftKey: true, code: "KeyK" });
    await flush();
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: "sub-hung-2",
      childThreadId: "hung-2",
      runId: "run-7",
    });

    // Changing the selected stalled seat's activeRunId in place detaches recovery until re-selected.
    stopSubagent.mockClear();
    act(() =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            "hung-2": makeChildShell("hung-2", {
              title: "Seat hung-2",
              activeRunId: "child-run-3",
            }),
          },
        },
      })),
    );
    expect(stage()?.querySelector('[data-triage-replacement="changed"]')).not.toBeNull();
    press("K", window, { shiftKey: true, code: "KeyK" });
    await flush();
    expect(stopSubagent).not.toHaveBeenCalled();
  });

  it("supports Serbian Cyrillic physical keys while ignoring IME, editable fields and repeat events", async () => {
    const NOW = T0_MS + 30 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    const { dispatchCommand, hydrate } = seedApprovals([
      approvalItem("req-a", "vp test run a.test.ts"),
      approvalItem("req-b", "vp test run b.test.ts"),
    ]);
    useCockpitStore.setState((state) => ({
      stopSubagent,
      shell: {
        ...state.shell,
        threadsById: {
          ...state.shell.threadsById,
          hung: makeChildShell("hung", { title: "Seat hung", activeRunId: "child-run-1" }),
        },
      },
      subagentTelemetryByKey: {
        hung: makeTelemetryEntry({
          key: "hung",
          subagentId: "sub-hung",
          owningThreadId: "thread-1",
          childThreadId: "hung",
          title: "Seat hung",
          waveId: "run-7:wave-0",
          lastTurnActivityAtMs: NOW - 5 * 60_000,
        }),
      },
    }));
    render();
    await hydrate();

    // IME composition, Process/Dead keys, and auto-repeat on Serbian physical keys never fire.
    press("а", window, { code: "KeyA", isComposing: true });
    press("Process", window, { code: "KeyA", keyCode: 229 });
    press("Dead", window, { code: "KeyA" });
    press("а", window, { code: "KeyA", repeat: true });
    press("д", window, { code: "KeyD", repeat: true });
    press("џ", window, { code: "KeyX", repeat: true });
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();

    // Editable controls (textarea, contenteditable descendant, focused input as activeElement)
    // swallow Serbian physical shortcuts.
    const textarea = document.createElement("textarea");
    const editableHost = document.createElement("div");
    editableHost.setAttribute("contenteditable", "true");
    const editableChild = document.createElement("span");
    editableHost.appendChild(editableChild);
    const focusedInput = document.createElement("input");
    container.append(textarea, editableHost, focusedInput);
    press("а", textarea, { code: "KeyA" });
    press("ј", editableChild, { code: "KeyJ" });
    focusedInput.focus();
    press("а", window, { code: "KeyA" });
    focusedInput.blur();
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(selectedText()).toContain("vp test run a.test.ts");

    // Serbian Cyrillic physical navigation (ј/к), physical digit jumps, and strike keys (џ/а/д).
    press("ј", window, { code: "KeyJ" });
    expect(selectedText()).toContain("vp test run b.test.ts");
    press("к", window, { code: "KeyK" });
    expect(selectedText()).toContain("vp test run a.test.ts");
    // Shift+Digit2 produces punctuation and must not jump.
    press('"', window, { code: "Digit2", shiftKey: true });
    expect(selectedText()).toContain("vp test run a.test.ts");
    press("2", window, { code: "Digit2" });
    expect(selectedText()).toContain("vp test run b.test.ts");

    press("џ", window, { code: "KeyX" });
    expect(
      [...container.querySelectorAll('.syn-triage-list [role="checkbox"]')].map((el) =>
        el.getAttribute("aria-checked"),
      ),
    ).toEqual(["false", "true"]);
    press("а", window, { code: "KeyA" });
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-b", "accept"],
    ]);

    dispatchCommand.mockClear();
    press("1", window, { code: "Digit1" });
    press("д", window, { code: "KeyD" });
    await flush();
    expect(responses(dispatchCommand)).toEqual([
      ["runtime-request.respond", "thread-1", "req-a", "decline"],
    ]);

    // Jump to stalled seat (item 4): Caps Lock Cyrillic К without Shift navigates up, never stops.
    dispatchCommand.mockClear();
    press("4", window, { code: "Digit4" });
    expect(selectedText()).toContain("Seat hung");
    press("К", window, { code: "KeyK", shiftKey: false });
    expect(selectedText()).toContain("Provide GITHUB_TOKEN");
    expect(stopSubagent).not.toHaveBeenCalled();

    press("4", window, { code: "Digit4" });
    press("С", window, { code: "KeyS", shiftKey: true });
    await flush();
    expect(dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: "hung", text: "status?" }),
    );
    press("Р", window, { code: "KeyR", shiftKey: true });
    await flush();
    expect(dispatchCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: "hung",
        text: "Continue the task from where you stopped.",
      }),
    );
    press("К", window, { code: "KeyK", shiftKey: true, repeat: true });
    await flush();
    expect(stopSubagent).not.toHaveBeenCalled();
    press("К", window, { code: "KeyK", shiftKey: true });
    await flush();
    expect(stopSubagent).toHaveBeenCalledWith("thread-1", {
      subagentId: "sub-hung",
      childThreadId: "hung",
      runId: "run-7",
    });
  });

  it("refuses a strike if live store state replaced the approval before React re-rendered", async () => {
    const { dispatchCommand, hydrate } = seedApprovals([approvalItem("req-a", "vp test run")]);
    render();
    await hydrate();

    // Mutate the store and fire the keypress in the same act tick so the listener still holds the
    // previous render closure while live store state already carries a replacement request.
    act(() => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            "thread-1": approvalRoot([approvalItem("req-b", "rm -rf build")]),
          },
        },
        activeThread: {
          ...state.activeThread,
          projection: approvalProjection([approvalItem("req-b", "rm -rf build")]),
        },
      }));
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("lays the deck, telemetry and stacked queue out without centering or early collapse", () => {
    const rule = (selector: string) => TRIAGE_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(rule(".syn-triage-telemetry")).toContain(
      "grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));",
    );
    expect(TRIAGE_CSS).not.toContain("max-width: 1180px");
    expect(rule(".syn-triage-deck")).toContain("--stream-measure: 100%;");
    expect(rule(".syn-triage-deck section[data-attention-tray] > div")).toContain(
      "margin-inline: 0;",
    );
    const stacked = TRIAGE_CSS.split("@media (max-width: 880px) {")[1]?.split("\n}")[0] ?? "";
    expect(stacked).toMatch(/\.syn-triage-queue \{\s*border-right: 0;\s*border-bottom: 1px solid/);
    expect(TRIAGE_CSS).not.toMatch(/rgba\(|0 0 \d+px -\d+px var\(/);
  });
});
