import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import {
  T0,
  makeProject,
  makeThreadShell,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { AttentionInboxModal } from "./AttentionInboxModal.tsx";

describe("AttentionInboxModal", () => {
  let root: Root;

  useCockpitTestRoot((view) => ({ root } = view));
  afterEach(() => act(() => void setLanguage("en")));

  it("relabels its own copy when the language changes while open and leaves thread data intact", async () => {
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeProject({ title: "Hobotnica" }) },
        threadsById: {
          "thread-1": makeThreadShell("thread-1", {
            title: "Ship Synaptic",
            pendingRuntimeRequest: { id: "req-1", kind: "command", createdAt: T0 },
            pendingOperatorActionCount: 3,
          }),
          "thread-2": makeThreadShell("thread-2", {
            title: "Seat Audit",
            pendingOperatorActions: [
              { kind: "approval", id: "req-2", summary: "Run pnpm install", createdAt: T0 },
            ],
            pendingOperatorActionCount: 1,
          }),
        },
      },
    });
    act(() => root.render(<AttentionInboxModal />));
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
    const rows = () =>
      [...dialog().querySelectorAll("li button")].map((row) =>
        [...row.children].map((part) => part.textContent),
      );
    expect(dialog().querySelector("h2")?.textContent).toBe("Attention Inbox");
    expect(rows()).toEqual([
      ["Approval required", "Approval · Hobotnica · Ship Synaptic"],
      ["Run pnpm install", "Approval · Hobotnica · Seat Audit"],
      ["2 more in this thread", "Hobotnica · Ship Synaptic"],
    ]);

    await act(() => setLanguage("sr-Cyrl"));
    expect(dialog().querySelector("h2")?.textContent).toBe("Сандуче пажње");
    expect(dialog().querySelector('[aria-label="Затвори сандуче пажње"]')).not.toBeNull();
    expect(rows()).toEqual([
      ["Потребно одобрење", "Одобрење · Hobotnica · Ship Synaptic"],
      ["Run pnpm install", "Одобрење · Hobotnica · Seat Audit"],
      ["Још 2 у овој нити", "Hobotnica · Ship Synaptic"],
    ]);

    await act(() => setLanguage("en"));
    expect(rows()[0]).toEqual(["Approval required", "Approval · Hobotnica · Ship Synaptic"]);
  });
});
