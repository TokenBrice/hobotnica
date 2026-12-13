// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import {
  T0,
  findButtonByText,
  makeChildShell,
  makeProject,
  makeProjection,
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
    ]);
    expect(cards().map((card) => card.querySelector(".syn-triage-pill")?.textContent)).toEqual([
      "EXEC APPROVAL",
      "OPERATOR QUESTION",
      "SECRET REQUEST",
      "PAUSED SEAT",
    ]);
    expect(cards()[2]?.textContent).toContain("Hobotnica · Ship Synaptic · Seat Audit");
    expect(container.textContent).toContain("J/K Navigate · 1-9 Jump · Esc Return");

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
