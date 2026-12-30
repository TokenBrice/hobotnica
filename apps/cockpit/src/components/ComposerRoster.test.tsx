import type {
  WireProviderStatus,
  WireServerSettings,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { dismissTopEscapeLayer } from "../state/escapeLayers.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

const provider: WireProviderStatus = {
  instanceId: "codex",
  driver: "codex",
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "0.42.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T10:00:00.000Z",
  models: [
    { slug: "gpt-5.4", name: "GPT-5.4", isDefault: true, isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const roster: WireTeamRoster = {
  id: "review-council",
  name: "Review Council",
  keywords: ["review council"],
  seats: [
    {
      id: "seat-1",
      label: "reviewer",
      count: 3,
      target: {
        providerInstanceId: "codex",
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      isolation: "worktree",
    },
    { id: "seat-2", label: "critic" },
  ],
};

function typeInto(textarea: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    textarea,
    value,
  );
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Composer matched rosters", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    useCockpitStore.setState({
      providers: [provider],
      settings: { teamRosters: [roster] } as unknown as WireServerSettings,
    });
  });

  const renderComposer = (onSubmitMessage: (payload: ComposerSubmitPayload) => Promise<void>) =>
    act(() => {
      root.render(
        <Composer
          draftKey="thread-1"
          threadId="thread-1"
          providers={[provider]}
          modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          runtimeMode="auto"
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={onSubmitMessage}
        />,
      );
    });

  it("shows a chip above the textarea for a text-only match, inspects seats, mutes it for this message, and sends the mute", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    useCockpitStore.setState({
      draftsByThreadId: {
        "thread-1": { text: "Please run the review council on auth", attachments: [] },
      },
    });
    renderComposer(onSubmitMessage);

    const chip = () => container.querySelector('[data-matched-roster="review-council"]');
    expect(chip()?.textContent).toBe("Matched: Review Council · 4 seats");
    const textarea = container.querySelector("textarea")!;
    expect(
      chip()!.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    act(() => {
      chip()!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    const popover = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Review Council seats"]',
    )!;
    expect(popover.textContent).not.toContain("reviewer");
    expect(popover.textContent).not.toContain("critic");
    expect(popover.textContent).toContain("gpt-5.4");
    expect(popover.textContent).toContain("codex · reasoningEffort high · worktree");
    expect(popover.textContent).toContain("×3");
    expect(popover.textContent).toContain("Inherit model");
    act(() => {
      popover.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[aria-label="Review Council seats"]')).toBeNull();

    const toggle = () => chip()!.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    act(() => {
      toggle().click();
    });
    textarea.focus();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(container.querySelector('[aria-label="Review Council seats"]')).toBeNull();

    act(() => {
      toggle().click();
    });
    act(() => {
      container
        .querySelector('[aria-label="Review Council seats"]')!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Review Council seats"]')).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Review Council seats"]')).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Mute Review Council for this message"]',
        )!
        .click();
    });
    expect(chip()).toBeNull();
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.suppressedRosterIds).toEqual([
      "review-council",
    ]);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Send message (Enter)"]')!
        .click();
    });
    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Please run the review council on auth",
        suppressedRosterIds: ["review-council"],
      }),
    );
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]).toBeUndefined();
  });

  it("omits suppressedRosterIds when nothing is muted and picks a roster from the @ menu, unmuting it", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    useCockpitStore.setState({
      draftsByThreadId: {
        "thread-1": { text: "", attachments: [], suppressedRosterIds: ["review-council"] },
      },
    });
    renderComposer(onSubmitMessage);
    const textarea = container.querySelector("textarea")!;

    act(() => {
      typeInto(textarea, "Ask @rev");
    });
    const menu = container.querySelector('[role="listbox"][aria-label="Team rosters"]');
    expect(menu?.textContent).toContain("Review Council");
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    const draft = useCockpitStore.getState().draftsByThreadId["thread-1"]!;
    expect(draft.text).toBe("Ask review council ");
    expect(draft.suppressedRosterIds).toEqual([]);
    await act(async () => {});
    expect(container.querySelector('[data-matched-roster="review-council"]')).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Send message (Enter)"]')!
        .click();
    });
    expect(onSubmitMessage.mock.calls[0]![0]).not.toHaveProperty("suppressedRosterIds");
  });

  it("matches, lists, and mutes read-only repo rosters for the active project, preferring local rosters on matching IDs", async () => {
    const repoOnly: WireTeamRoster = {
      id: "repo-sweep",
      name: "Repo Sweep",
      keywords: ["repo sweep"],
      seats: [{ id: "seat-1", label: "critic", count: 2 }],
    };
    const shadowed: WireTeamRoster = { ...roster, name: "Repo Council" };
    const shell = useCockpitStore.getState().shell;
    useCockpitStore.setState({
      shell: {
        ...shell,
        projectsById: {
          "project-1": {
            ...({} as (typeof shell.projectsById)[string]),
            id: "project-1",
            repoTeamRosters: [repoOnly, shadowed],
          },
        },
      },
      draftsByThreadId: {
        __draft__: { text: "Run a repo sweep and the review council", attachments: [] },
      },
    });
    act(() => {
      root.render(
        <Composer
          draftKey="__draft__"
          threadId={null}
          projectId="project-1"
          providers={[provider]}
          modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={vi.fn()}
        />,
      );
    });
    await act(async () => {});

    expect(container.querySelector('[data-matched-roster="repo-sweep"]')?.textContent).toBe(
      "Matched: Repo Sweep · 2 seats",
    );
    expect(container.querySelector('[data-matched-roster="review-council"]')?.textContent).toBe(
      "Matched: Review Council · 4 seats",
    );
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Mute Repo Sweep for this message"]')!
        .click();
    });
    expect(container.querySelector('[data-matched-roster="repo-sweep"]')).toBeNull();
    expect(useCockpitStore.getState().draftsByThreadId["__draft__"]?.suppressedRosterIds).toEqual([
      "repo-sweep",
    ]);

    act(() => {
      typeInto(container.querySelector("textarea")!, "Ask @repo");
    });
    const menu = container.querySelector('[role="listbox"][aria-label="Team rosters"]');
    expect(menu?.textContent).toContain("Repo Sweep");
    expect(menu?.textContent).not.toContain("Repo Council");

    // Open slash/roster menu and inspected roster popover register with the Escape layer stack.
    let dismissed = false;
    act(() => {
      dismissed = dismissTopEscapeLayer();
    });
    expect(dismissed).toBe(true);
    expect(container.querySelector('[role="listbox"][aria-label="Team rosters"]')).toBeNull();

    act(() => {
      typeInto(container.querySelector("textarea")!, "Run the review council");
    });
    await act(async () => {});

    const chipToggle = container.querySelector<HTMLButtonElement>(
      '[data-matched-roster="review-council"] button[aria-expanded]',
    )!;
    act(() => {
      chipToggle.click();
    });
    expect(
      container.querySelector('[role="dialog"][aria-label="Review Council seats"]'),
    ).not.toBeNull();
    chipToggle.focus();
    act(() => {
      dismissed = dismissTopEscapeLayer();
    });
    expect(dismissed).toBe(true);
    expect(
      container.querySelector('[role="dialog"][aria-label="Review Council seats"]'),
    ).toBeNull();
  });
});
