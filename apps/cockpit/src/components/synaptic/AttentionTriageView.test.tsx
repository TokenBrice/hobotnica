// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { closeContextMenu, openContextMenu } from "../../state/contextMenu.ts";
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
import type { NeedsYouTrayProps } from "../NeedsYouTray.tsx";
import { AttentionTriageView } from "./AttentionTriageView.tsx";
import { SynapticTopbar } from "./SynapticTopbar.tsx";

const trayMode = vi.hoisted(() => ({ real: false }));

// The stand-in shows the single controlled card, as the real tray does; integration tests mount
// the real tray instead.
vi.mock("../NeedsYouTray.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../NeedsYouTray.tsx")>();
  return {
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
        nativeRequestRef: null,
        kind: "command" as const,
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
          activeThread: { ...state.activeThread, projection: approvalProjection(items) },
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
      approvalItem("req-a", "vp test run"),
      approvalItem("req-b", "vp test run"),
      approvalItem("req-c", "vp test run"),
      approvalItem("req-warned", "vp test run", {
        options: [{ decision: "accept", label: "Approve", warning: "Touches main" }],
      }),
      approvalItem("req-hooks", "vp test run", {
        pushHooks: { branch: "main", files: [], commands: [] },
      }),
      approvalItem("req-fix", "pnpm lint --fix"),
      approvalItem("req-rm", "pnpm lint && rm -rf ~"),
    ]);
    render();
    expect(container.querySelector('[aria-label="Batch strikes"]')).toBeNull();

    await hydrate();
    const batch = container.querySelector('[data-batch-command="vp test run"]');
    expect(batch?.textContent).toContain("▣ 3× EXEC · IDENTICAL");
    expect(batch?.querySelector(".syn-triage-cmd")?.textContent).toBe("vp test run");
    expect(batch?.textContent).toContain("main checkout");
    const strike = batch?.querySelector<HTMLButtonElement>("[data-batch-strike]");
    expect(strike?.textContent).toBe("APPROVE 3");

    // `pnpm lint` commands share a prefix but differ: every full command is listed for review,
    // and nothing in the group strikes in one click.
    const review = container.querySelector('[data-discovery-prefix="pnpm lint"]');
    expect(review?.textContent).toContain("◇ 2 SIMILAR · pnpm lint … · 2 DISTINCT");
    expect(
      [...(review?.querySelectorAll(".syn-triage-cmd") ?? [])].map((cmd) => cmd.textContent),
    ).toEqual(["pnpm lint --fix", "pnpm lint && rm -rf ~"]);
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

  it("asks for a second confirmation before approving a batch larger than five", async () => {
    const { dispatchCommand, hydrate } = seedApprovals(
      Array.from({ length: 6 }, (_, index) => approvalItem(`req-${index}`, "vp test run")),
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
      Array.from({ length: 6 }, (_, index) => approvalItem(`${prefix}-${index}`, command));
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
    expect(strike()?.getAttribute("data-batch-strike")).toBe("vp test run --update");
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
    expect(selectedText()).toContain("Run pnpm install");
    expect(stage()?.textContent).toContain("The request you opened was already resolved.");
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
          lastTurnActivityAtMs: NOW - 4 * 60_000,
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
          lastTurnActivityAtMs: NOW - 4 * 60_000,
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
    expect(cards()[2]?.textContent).toContain("4м");
    const stalledStage = container.querySelector(".syn-triage-stage")?.textContent;
    expect(stalledStage).toContain("4м без активности");
    expect(stalledStage).toContain("РАВНА ЛИНИЈА 4м");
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
      approvalItem("req-a", "vp test run"),
      approvalItem("req-b", "vp test run"),
      approvalItem("req-fix", "pnpm lint --fix"),
      approvalItem("req-rm", "pnpm lint && rm -rf ~"),
    ]);
    render();
    await hydrate();
    const label = (selector: string) =>
      container.querySelector(`${selector} .syn-triage-batch-label`)?.textContent;
    expect(label('[data-batch-command="vp test run"]')).toBe("▣ 2× EXEC · IDENTICAL");

    await act(() => setLanguage("sr-Cyrl"));
    expect(label('[data-batch-command="vp test run"]')).toBe("▣ 2× ИЗВРШАВАЊЕ · ИДЕНТИЧНО");
    expect(label('[data-discovery-prefix="pnpm lint"]')).toBe(
      "◇ СЛИЧНО: 2 · pnpm lint … · РАЗЛИЧИТО: 2",
    );
    expect(
      [...container.querySelectorAll(".syn-triage-batches .syn-triage-cmd")].map(
        (cmd) => cmd.textContent,
      ),
    ).toEqual(["pnpm lint --fix", "pnpm lint && rm -rf ~", "vp test run"]);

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
