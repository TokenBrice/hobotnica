import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  findButtonByText,
  makeProject,
  makeProjection,
  makeThreadShell,
  T0,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { mockResizeObserver } from "../testUtils/mockResizeObserver.ts";
import type { QuoteTarget } from "./quoteExcerpt.ts";
import { Timeline } from "./Timeline.tsx";

const SOURCE_ID = "thread-source";
const SAME_PROJECT_ID = "thread-same";
const OTHER_PROJECT_ID = "thread-other";

const REPLY = [
  "Root cause: the parser drops trailing commas.",
  "",
  "```ts",
  "return items.filter(Boolean);",
  "```",
  "",
  "Signed log at https://logs.example.com/run.txt?X-Amz-Signature=abc123 for reference.",
].join("\n");

function baseItem(id: string, ordinal: number) {
  return {
    id,
    threadId: SOURCE_ID,
    runId: "run-1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: T0,
    completedAt: T0,
    updatedAt: T0,
  };
}

function row(
  item: WireOrchestrationV2ProjectedTurnItem["item"],
): WireOrchestrationV2ProjectedTurnItem {
  return {
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: SOURCE_ID,
    sourceItemId: item.id,
    item,
  };
}

const USER_ROW = row({
  ...baseItem("u-1", 0),
  type: "user_message",
  createdBy: "user",
  creationSource: "web",
  messageId: "msg-u-1",
  inputIntent: "turn_start",
  text: "Why does parsing fail?",
  attachments: [],
});

const ASSISTANT_ROW = row({
  ...baseItem("a-1", 1),
  type: "assistant_message",
  createdBy: "user",
  creationSource: "web",
  messageId: "msg-a-1",
  inputIntent: "turn_start",
  text: REPLY,
  attachments: [],
  streaming: false,
} as WireOrchestrationV2ProjectedTurnItem["item"]);

const COMMAND_ROW = row({
  ...baseItem("c-1", 2),
  type: "command_execution",
  title: "git status",
  input: "git status",
  exitCode: 0,
} as WireOrchestrationV2ProjectedTurnItem["item"]);

const TARGETS: ReadonlyArray<QuoteTarget> = [
  {
    threadId: SAME_PROJECT_ID,
    projectId: "proj-alpha",
    pane: 2,
    title: "Write the tests",
    project: "Alpha",
    branch: "feat/tests",
  },
  {
    threadId: OTHER_PROJECT_ID,
    projectId: "proj-beta",
    pane: 3,
    title: "Ship the docs",
    project: "Beta",
    branch: null,
  },
];

function shell(id: string, overrides: Partial<WireOrchestrationV2ThreadShell> = {}) {
  return makeThreadShell(id, { projectId: "proj-alpha", ...overrides });
}

function seedStore(rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>) {
  const state = useCockpitStore.getState();
  useCockpitStore.setState({
    activeThreadId: SOURCE_ID,
    workspace: {
      order: [SOURCE_ID, SAME_PROJECT_ID, OTHER_PROJECT_ID],
      recent: [SOURCE_ID, SAME_PROJECT_ID, OTHER_PROJECT_ID],
      count: 3,
      focus: false,
      replacement: null,
    },
    activeThread: {
      ...createInitialActiveThreadState(),
      threadId: SOURCE_ID,
      projection: makeProjection(
        SOURCE_ID,
        { turnItems: rows.map((entry) => entry.item), visibleTurnItems: rows },
        { title: "Fix the parser", branch: "feat/parser", projectId: "proj-alpha" },
      ),
    },
    shell: {
      ...state.shell,
      projectsById: {
        "proj-alpha": makeProject({ id: "proj-alpha", title: "Alpha" }),
        "proj-beta": makeProject({ id: "proj-beta", title: "Beta" }),
      },
      threadsById: {
        [SOURCE_ID]: shell(SOURCE_ID, { title: "Fix the parser", branch: "feat/parser" }),
        [SAME_PROJECT_ID]: shell(SAME_PROJECT_ID, { title: "Write the tests" }),
        [OTHER_PROJECT_ID]: shell(OTHER_PROJECT_ID, { projectId: "proj-beta" }),
      },
    },
    draftsByThreadId: {
      [OTHER_PROJECT_ID]: {
        text: "Existing plan for docs.",
        attachments: [
          { type: "image", id: "att-1", name: "shot.png", mimeType: "image/png", sizeBytes: 3 },
        ],
        modelSelection: { instanceId: "codex", model: "gpt-6-luna" },
      },
    },
  } as Partial<ReturnType<typeof useCockpitStore.getState>>);
}

function installMockResizeObserver() {
  let observer: ReturnType<typeof mockResizeObserver> | undefined;
  beforeEach(() => {
    observer = mockResizeObserver();
  });
  afterEach(() => observer?.restore());
}

function messageEl(container: HTMLElement) {
  return container.querySelector<HTMLElement>('[data-message-item-id="a-1"]')!;
}

function radio(container: HTMLElement, value: string) {
  return container.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
}

describe("Timeline Quote into…", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));
  installMockResizeObserver();

  it("offers no quote action without targets from the parent", () => {
    seedStore([USER_ROW, ASSISTANT_ROW]);
    act(() => root.render(<Timeline threadId={SOURCE_ID} onOpenImage={vi.fn()} />));

    expect(
      messageEl(container).querySelector('[aria-label="Quote into another draft"]'),
    ).toBeNull();
    expect(
      messageEl(container).querySelector('button[aria-label="Copy assistant response"]'),
    ).not.toBeNull();
  });

  it("appends a sanitized blockquote to the chosen draft, keeps its files and choices, and undoes until changed", () => {
    seedStore([USER_ROW, ASSISTANT_ROW]);
    const onQuoteTarget = vi.fn();
    act(() =>
      root.render(
        <Timeline
          threadId={SOURCE_ID}
          onOpenImage={vi.fn()}
          quoteTargets={TARGETS}
          onQuoteTarget={onQuoteTarget}
        />,
      ),
    );

    const trigger = messageEl(container).querySelector<HTMLButtonElement>(
      'button[aria-label="Quote into another draft"]',
    )!;
    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const panel = container.querySelector<HTMLElement>("section.quote-into")!;
    const add = findButtonByText(panel, "Add to draft")!;
    // The destination is always an explicit choice.
    expect(add.disabled).toBe(true);
    expect(radio(container, "reply").checked).toBe(true);
    expect(panel.textContent).toContain("Code · ts · 1 line");
    expect(panel.textContent).toContain("Ship the docs");
    expect(panel.textContent).toContain("⑂ feat/tests");

    act(() => radio(container, OTHER_PROJECT_ID).click());
    expect(panel.textContent).toContain("Other project");
    const route = panel.querySelector('[data-testid="quote-into-route"]')!;
    expect(route.textContent).toContain("Alpha");
    expect(route.textContent).toContain("⑂ feat/parser");
    expect(route.textContent).toContain("Beta");
    const preview = panel.querySelector("pre")!.textContent!;
    expect(preview.startsWith("> From Alpha / Fix the parser (feat/parser)\n>\n")).toBe(true);
    expect(preview).not.toContain("X-Amz-Signature");

    act(() => radio(container, "code-0").click());
    act(() => findButtonByText(panel, "Add to draft")!.click());

    const quoted = [
      "Existing plan for docs.",
      "",
      "> From Alpha / Fix the parser (feat/parser)",
      ">",
      "> ```ts",
      "> return items.filter(Boolean);",
      "> ```",
      "",
      "",
    ].join("\n");
    const draft = useCockpitStore.getState().draftsByThreadId[OTHER_PROJECT_ID]!;
    expect(draft.text).toBe(quoted);
    expect(draft.attachments.map((attachment) => attachment.id)).toEqual(["att-1"]);
    expect(draft.modelSelection).toEqual({ instanceId: "codex", model: "gpt-6-luna" });
    expect(useCockpitStore.getState().draftsByThreadId[SAME_PROJECT_ID]).toBeUndefined();
    expect(onQuoteTarget).toHaveBeenCalledExactlyOnceWith(OTHER_PROJECT_ID);
    expect(container.querySelector("section.quote-into")).toBeNull();

    const receipt = container.querySelector<HTMLElement>(".quote-into-receipt")!;
    expect(receipt.textContent).toContain("Quoted into Ship the docs");
    act(() => findButtonByText(receipt, "Undo")!.click());
    const undone = useCockpitStore.getState().draftsByThreadId[OTHER_PROJECT_ID]!;
    expect(undone.text).toBe("Existing plan for docs.");
    expect(undone.attachments.map((attachment) => attachment.id)).toEqual(["att-1"]);
    expect(container.querySelector(".quote-into-receipt")).toBeNull();

    // Once the operator edits the destination, Undo disappears instead of clobbering the edit.
    act(() => trigger.click());
    act(() => radio(container, SAME_PROJECT_ID).click());
    act(() => findButtonByText(container, "Add to draft")!.click());
    expect(container.querySelector(".quote-into-receipt")).not.toBeNull();
    act(() =>
      useCockpitStore.getState().updateThreadDraft(SAME_PROJECT_ID, (current) => ({
        ...current,
        text: `${current.text}My reply`,
      })),
    );
    expect(container.querySelector(".quote-into-receipt")).toBeNull();
    expect(useCockpitStore.getState().draftsByThreadId[SAME_PROJECT_ID]!.text).toContain(
      "My reply",
    );
  });

  it("refuses a destination that closed while the picker was open", () => {
    seedStore([USER_ROW, ASSISTANT_ROW]);
    const onQuoteTarget = vi.fn();
    act(() =>
      root.render(
        <Timeline
          threadId={SOURCE_ID}
          onOpenImage={vi.fn()}
          quoteTargets={TARGETS}
          onQuoteTarget={onQuoteTarget}
        />,
      ),
    );
    act(() =>
      messageEl(container)
        .querySelector<HTMLButtonElement>('button[aria-label="Quote into another draft"]')!
        .click(),
    );
    act(() => radio(container, SAME_PROJECT_ID).click());
    act(() =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: {
            ...state.shell.threadsById,
            [SAME_PROJECT_ID]: shell(SAME_PROJECT_ID, { archivedAt: T0 }),
          },
        },
      })),
    );
    act(() => findButtonByText(container, "Add to draft")!.click());

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("no longer open");
    expect(useCockpitStore.getState().draftsByThreadId[SAME_PROJECT_ID]).toBeUndefined();
    expect(onQuoteTarget).not.toHaveBeenCalled();
    expect(findButtonByText(container, "Add to draft")!.disabled).toBe(true);

    act(() => {
      container
        .querySelector("section.quote-into")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector("section.quote-into")).toBeNull();
  });

  it("distinguishes identical project and chat titles by pane and refuses a stale destination", () => {
    seedStore([ASSISTANT_ROW]);
    const onQuoteTarget = vi.fn();
    const targets = TARGETS.map((target) => ({
      ...target,
      title: "Review",
      project: "Alpha",
      branch: "main",
    }));
    act(() =>
      root.render(
        <Timeline
          threadId={SOURCE_ID}
          onOpenImage={vi.fn()}
          quoteTargets={targets}
          onQuoteTarget={onQuoteTarget}
        />,
      ),
    );
    act(() =>
      messageEl(container)
        .querySelector<HTMLButtonElement>('button[aria-label="Quote into another draft"]')!
        .click(),
    );
    const second = radio(container, SAME_PROJECT_ID);
    const third = radio(container, OTHER_PROJECT_ID);
    expect(second.closest("label")?.textContent).toContain("Pane 2");
    expect(second.closest("label")?.textContent).not.toContain("Other project");
    expect(third.closest("label")?.textContent).toContain("Pane 3");
    expect(third.closest("label")?.textContent).toContain("Other project");
    act(() => third.click());
    act(() => useCockpitStore.getState().closePane(OTHER_PROJECT_ID));
    act(() => findButtonByText(container, "Add to draft")!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("no longer open");
    expect(useCockpitStore.getState().draftsByThreadId[OTHER_PROJECT_ID]?.text).toBe(
      "Existing plan for docs.",
    );
    expect(onQuoteTarget).not.toHaveBeenCalled();
  });

  it("prefers text selected inside the reply and ignores selections elsewhere", () => {
    seedStore([USER_ROW, ASSISTANT_ROW]);
    act(() =>
      root.render(
        <Timeline
          threadId={SOURCE_ID}
          onOpenImage={vi.fn()}
          quoteTargets={TARGETS}
          onQuoteTarget={vi.fn()}
        />,
      ),
    );
    const message = messageEl(container);
    const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
    let textNode: Node | null = walker.nextNode();
    while (textNode !== null && !textNode.textContent?.includes("trailing commas")) {
      textNode = walker.nextNode();
    }
    const start = textNode!.textContent!.indexOf("trailing commas");
    const range = document.createRange();
    range.setStart(textNode!, start);
    range.setEnd(textNode!, start + "trailing commas".length);
    globalThis.getSelection()!.removeAllRanges();
    globalThis.getSelection()!.addRange(range);

    const trigger = message.querySelector<HTMLButtonElement>(
      'button[aria-label="Quote into another draft"]',
    )!;
    act(() => trigger.click());
    expect(radio(container, "selection").checked).toBe(true);
    expect(container.querySelector("section.quote-into pre")!.textContent).toContain(
      "> trailing commas",
    );
    act(() => trigger.click());

    const userText = container.querySelector('[data-message-role="user"]')!;
    const outside = document.createRange();
    outside.selectNodeContents(userText);
    globalThis.getSelection()!.removeAllRanges();
    globalThis.getSelection()!.addRange(outside);
    act(() => trigger.click());
    expect(container.querySelector('input[value="selection"]')).toBeNull();
    expect(radio(container, "reply").checked).toBe(true);
    globalThis.getSelection()!.removeAllRanges();
  });
});

describe("Timeline Quote in reply", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));
  installMockResizeObserver();

  const PLAN_ROW = row({
    ...baseItem("p-1", 3),
    type: "proposed_plan",
    planId: "plan-1",
    markdown: "1. Fix the parser\n2. Ship it",
    streaming: false,
  } as WireOrchestrationV2ProjectedTurnItem["item"]);
  const render = (onQuoteTarget?: (threadId: string) => void) =>
    act(() =>
      root.render(
        <Timeline threadId={SOURCE_ID} onOpenImage={vi.fn()} onQuoteTarget={onQuoteTarget} />,
      ),
    );
  const buttons = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("[data-quote-in-reply]"));
  const draft = () => useCockpitStore.getState().draftsByThreadId[SOURCE_ID]?.text;
  const selectText = (text: string) => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node !== null) {
      if (node.textContent?.includes(text)) break;
      node = walker.nextNode();
    }
    const start = node!.textContent!.indexOf(text);
    const range = document.createRange();
    range.setStart(node!, start);
    range.setEnd(node!, start + text.length);
    globalThis.getSelection()!.removeAllRanges();
    globalThis.getSelection()!.addRange(range);
  };

  it("appends a plain blockquote to the same thread's draft without sending, and undoes until edited", () => {
    seedStore([USER_ROW, ASSISTANT_ROW]);
    const dispatchCommand = vi.fn();
    useCockpitStore.setState({ dispatchCommand } as never);
    useCockpitStore
      .getState()
      .updateThreadDraft(SOURCE_ID, (current) => ({ ...current, text: "About this:" }));
    const onQuoteTarget = vi.fn();
    render(onQuoteTarget);

    expect(buttons().map((button) => button.textContent)).toEqual(["Quote in reply"]);
    act(() => buttons()[0]!.click());
    expect(
      draft()!.startsWith("About this:\n\n> Root cause: the parser drops trailing commas.\n>\n"),
    ).toBe(true);
    expect(draft()).not.toContain("> From ");
    expect(draft()).not.toContain("X-Amz-Signature");
    expect(onQuoteTarget).toHaveBeenCalledExactlyOnceWith(SOURCE_ID);
    expect(dispatchCommand).not.toHaveBeenCalled();

    const receipt = () => container.querySelector<HTMLElement>(".quote-into-receipt");
    expect(receipt()?.textContent).toContain("Quoted in your draft. Nothing is sent.");
    act(() => findButtonByText(receipt()!, "Undo")!.click());
    expect(draft()).toBe("About this:");
    expect(receipt()).toBeNull();

    act(() => buttons()[0]!.click());
    act(() =>
      useCockpitStore
        .getState()
        .updateThreadDraft(SOURCE_ID, (current) => ({ ...current, text: `${current.text}Why?` })),
    );
    expect(receipt()).toBeNull();
    expect(draft()!.endsWith("Why?")).toBe(true);
  });

  it("redacts a selection inside a private key for both local and sibling drafts", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nprivateBodyLine\n-----END PRIVATE KEY-----";
    seedStore([
      row({
        ...ASSISTANT_ROW.item,
        text: "```\n" + key + "\n```",
      } as WireOrchestrationV2ProjectedTurnItem["item"]),
    ]);
    act(() =>
      root.render(
        <Timeline
          threadId={SOURCE_ID}
          onOpenImage={vi.fn()}
          quoteTargets={[TARGETS[0]!]}
          onQuoteTarget={vi.fn()}
        />,
      ),
    );
    selectText("privateBodyLine");
    act(() => buttons()[0]!.click());
    expect(draft()).toBe("> [private key removed]\n\n");

    selectText("privateBodyLine");
    act(() => container.querySelector<HTMLButtonElement>("[data-quote-quick]")!.click());
    globalThis.getSelection()!.removeAllRanges();
    const sibling = useCockpitStore.getState().draftsByThreadId[SAME_PROJECT_ID]?.text;
    expect(sibling).toContain("> [private key removed]");
    expect(sibling).not.toContain("privateBodyLine");
  });

  it("keeps the selection from the press even when the click clears it", () => {
    seedStore([PLAN_ROW, ASSISTANT_ROW]);
    render(vi.fn());
    const [plan, reply] = buttons();
    selectText("Ship it");
    act(() => {
      plan!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      globalThis.getSelection()!.removeAllRanges();
      plan!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(draft()).toBe("> Ship it\n\n");

    // A selection in the plan does not leak into a quote of the reply.
    selectText("Ship it");
    act(() => reply!.click());
    expect(draft()).toContain("> Root cause:");
    globalThis.getSelection()!.removeAllRanges();
  });

  it("quotes a whole settled plan, and offers nothing while it drafts or without a composer", () => {
    seedStore([PLAN_ROW]);
    render(vi.fn());
    act(() => buttons()[0]!.click());
    expect(draft()).toBe("> 1. Fix the parser\n> 2. Ship it\n\n");

    render();
    expect(buttons()).toHaveLength(0);

    seedStore([
      row({ ...PLAN_ROW.item, streaming: true } as WireOrchestrationV2ProjectedTurnItem["item"]),
    ]);
    render(vi.fn());
    expect(buttons()).toHaveLength(0);
  });
});

describe("Timeline narrative focus", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));
  installMockResizeObserver();

  it("shows lone finished tool rows individually when off, folds them in routine/turns mode, and keeps them raw when raw tools are on", () => {
    seedStore([USER_ROW, COMMAND_ROW]);
    useCockpitStore.setState({ synapseNarrativeFocus: false, toolGroupingMode: "off" });
    act(() => root.render(<Timeline threadId={SOURCE_ID} onOpenImage={vi.fn()} />));
    expect(container.querySelectorAll('[data-work-log-group="true"]')).toHaveLength(0);
    expect(container.textContent).toContain("git status");

    act(() => useCockpitStore.getState().setToolGroupingMode("routine"));
    expect(container.querySelectorAll('[data-work-log-group="true"]')).toHaveLength(1);

    act(() =>
      useCockpitStore.setState((state) => ({
        uiPrefs: { ...state.uiPrefs, showRawDelegationTools: true },
      })),
    );
    expect(container.querySelectorAll('[data-work-log-group="true"]')).toHaveLength(0);
    expect(container.textContent).toContain("git status");
  });

  it("offers one-click quick-quoting only for a sole same-project sibling pane with Undo", () => {
    seedStore([USER_ROW, ASSISTANT_ROW]);
    const onQuoteTarget = vi.fn();
    act(() =>
      root.render(
        <Timeline
          threadId={SOURCE_ID}
          onOpenImage={vi.fn()}
          quoteTargets={[TARGETS[0]!]}
          onQuoteTarget={onQuoteTarget}
        />,
      ),
    );

    const quickBtn = container.querySelector<HTMLButtonElement>("[data-quote-quick]")!;
    expect(quickBtn).not.toBeNull();
    expect(quickBtn.textContent).toContain("02");

    act(() => quickBtn.click());
    expect(onQuoteTarget).toHaveBeenCalledExactlyOnceWith(SAME_PROJECT_ID);
    expect(useCockpitStore.getState().draftsByThreadId[SAME_PROJECT_ID]?.text).toContain(
      "Root cause: the parser drops trailing commas.",
    );
    expect(container.querySelector(".quote-into-receipt")?.textContent).toContain("Undo");

    // Cross-project sole sibling must NOT offer 1-click quick-quote (explicit confirmation required).
    act(() =>
      root.render(
        <Timeline
          threadId={SOURCE_ID}
          onOpenImage={vi.fn()}
          quoteTargets={[TARGETS[1]!]}
          onQuoteTarget={onQuoteTarget}
        />,
      ),
    );
    expect(container.querySelector("[data-quote-quick]")).toBeNull();
  });
});
