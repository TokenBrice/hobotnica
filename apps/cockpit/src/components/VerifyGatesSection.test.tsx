import type {
  WireOrchestrationProjectShell,
  WireServerSettings,
  WireServerUpdateSettingsInput,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { parseBoundedVerifyGateInt } from "../state/verifyGates.ts";
import { VerifyGatesSection } from "./VerifyGatesSection.tsx";

const T0 = "2026-11-29T10:00:00.000Z";
const NOW = "2026-11-29T12:34:56.000Z";
const HASH_NEW = "1".repeat(64);
const HASH_OK = "2".repeat(64);
const HASH_CHANGED = "3".repeat(64);
const HASH_OLD = "4".repeat(64);

const project: WireOrchestrationProjectShell = {
  id: "proj-1",
  title: "Hobotnica",
  workspaceRoot: "/workspace/hobotnica",
  defaultModelSelection: null,
  scripts: [],
  createdAt: T0,
  updatedAt: T0,
  proposedVerifyGates: [
    {
      name: "lint",
      command: "vp run lint",
      cwd: "apps/cockpit",
      definitionHash: HASH_NEW,
      approvalStatus: "unapproved",
    },
    { name: "check", command: "vp run check", definitionHash: HASH_OK, approvalStatus: "matches" },
    {
      name: "test",
      command: "vp test run --maxWorkers=4",
      timeoutMs: 120_000,
      requireBefore: ["pr_merge"],
      autoRunOn: ["pre_pr"],
      definitionHash: HASH_CHANGED,
      approvalStatus: "differs",
    },
  ],
};

const approvedCheck = {
  name: "check",
  command: "vp run check",
  definitionHash: HASH_OK,
  approvedAt: T0,
};
const approvedTest = {
  name: "test",
  command: "vp test run",
  definitionHash: HASH_OLD,
  approvedAt: T0,
};

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

describe("VerifyGatesSection operator consent", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;
  let updateSettings: ReturnType<
    typeof vi.fn<(input: WireServerUpdateSettingsInput) => Promise<WireServerSettings>>
  >;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    updateSettings = vi
      .fn<(input: WireServerUpdateSettingsInput) => Promise<WireServerSettings>>()
      .mockResolvedValue({} as WireServerSettings);
    useCockpitStore.setState({
      updateSettings,
      shell: { ...createInitialShellState(), projectsById: { "proj-1": project } },
      settings: {
        projectSettingsOverrides: {
          "proj-1": { defaultRuntimeMode: "auto", verifyGates: [approvedCheck, approvedTest] },
        },
      } as unknown as WireServerSettings,
    });
    act(() => {
      root.render(<VerifyGatesSection onActionError={vi.fn()} />);
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const proposal = (name: string) => container.querySelector(`[data-proposed-gate="${name}"]`)!;
  const approved = (name: string) => container.querySelector(`[data-approved-gate="${name}"]`)!;
  const sentGates = () =>
    updateSettings.mock.calls.at(-1)![0].patch.projectSettingsOverrides?.["proj-1"]?.verifyGates;

  it("badges each proposal and shows the exact pinned definition before approval", () => {
    expect(proposal("lint").textContent).toContain("Needs approval");
    expect(proposal("check").textContent).toContain("Approved");
    expect(proposal("test").textContent).toContain("Changed in hobotnica.json");

    const lint = proposal("lint");
    expect(lint.textContent).toContain("vp run lint");
    expect(lint.textContent).toContain("apps/cockpit");
    expect(lint.textContent).toContain("60000 ms");
    expect(lint.textContent).toContain("Max consecutive failures3");
    expect(lint.querySelector("[data-definition-hash]")?.textContent).toBe(HASH_NEW);
    expect(findButton(proposal("check"), "Approve")).toBeUndefined();

    const changes = proposal("test").querySelector('[aria-label="Changes to test"]')!;
    expect(changes.textContent).toContain("command: vp test run -> vp test run --maxWorkers=4");
    expect(changes.textContent).toContain("timeoutMs: 60000 -> 120000");
    expect(changes.textContent).toContain("requireBefore: None -> pr_merge");
    expect(changes.textContent).toContain("autoRunOn: None -> pre_pr");
    expect(changes.textContent).toContain(HASH_OLD);
  });

  it("approves a proposal with its server hash and a fresh UTC approvedAt", async () => {
    await act(async () => {
      findButton(proposal("lint"), "Approve")!.click();
      await Promise.resolve();
    });
    expect(updateSettings).toHaveBeenCalledTimes(1);
    const patch = updateSettings.mock.calls[0]![0].patch;
    expect(patch.projectSettingsOverrides?.["proj-1"]?.defaultRuntimeMode).toBe("auto");
    expect(sentGates()).toEqual([
      approvedCheck,
      approvedTest,
      {
        name: "lint",
        command: "vp run lint",
        cwd: "apps/cockpit",
        definitionHash: HASH_NEW,
        approvedAt: NOW,
      },
    ]);
  });

  it("replaces the changed approval in place on Approve update", async () => {
    await act(async () => {
      findButton(proposal("test"), "Approve update")!.click();
      await Promise.resolve();
    });
    expect(sentGates()).toEqual([
      approvedCheck,
      {
        name: "test",
        command: "vp test run --maxWorkers=4",
        timeoutMs: 120_000,
        requireBefore: ["pr_merge"],
        autoRunOn: ["pre_pr"],
        definitionHash: HASH_CHANGED,
        approvedAt: NOW,
      },
    ]);
  });

  it("removes an approval and resets a failure counter by re-approving with a fresh timestamp", async () => {
    await act(async () => {
      findButton(approved("test"), "Remove")!.click();
      await Promise.resolve();
    });
    expect(sentGates()).toEqual([approvedCheck]);

    await act(async () => {
      findButton(approved("check"), "Reset failure counter")!.click();
      await Promise.resolve();
    });
    expect(sentGates()).toEqual([{ ...approvedCheck, approvedAt: NOW }, approvedTest]);
  });

  it("adds a local gate only after showing its computed SHA-256", async () => {
    act(() => {
      findButton(container, "Add local gate")!.click();
    });
    const form = container.querySelector('form[aria-label="Local verification gate"]')!;
    const setValue = (id: string, value: string) => {
      const input = form.querySelector<HTMLInputElement>(`#${id}`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    act(() => {
      setValue("verify-gate-name", "check");
      setValue("verify-gate-command", "vp run check:changed");
      form.querySelector<HTMLInputElement>("#verify-gate-pr_create")!.click();
      form.querySelector<HTMLInputElement>("#verify-gate-pre-pr")!.click();
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(form.textContent).toContain(
        "6c58c906953134ca9c3689fb89a2fccf1f478076188040c0eeb857695afdb001",
      );
    });
    expect(updateSettings).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(NOW));
    await act(async () => {
      findButton(form, "Approve gate")!.click();
      await Promise.resolve();
    });
    expect(sentGates()).toEqual([
      {
        name: "check",
        command: "vp run check:changed",
        cwd: ".",
        timeoutMs: 60_000,
        isolatedCheckout: false,
        maxConsecutiveFailures: 3,
        requireBefore: ["pr_create"],
        autoRunOn: ["pre_pr"],
        definitionHash: "6c58c906953134ca9c3689fb89a2fccf1f478076188040c0eeb857695afdb001",
        approvedAt: NOW,
      },
      approvedTest,
    ]);
  });

  it("never writes settings without an explicit click", () => {
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("derives proposal approvalStatus live so clicking Approve immediately updates the badge to Approved", async () => {
    updateSettings.mockImplementation(async (input) => {
      const nextGates = input.patch.projectSettingsOverrides?.["proj-1"]?.verifyGates ?? [];
      const nextSettings = {
        projectSettingsOverrides: {
          "proj-1": { defaultRuntimeMode: "auto", verifyGates: nextGates },
        },
      } as unknown as WireServerSettings;
      useCockpitStore.setState({ settings: nextSettings });
      return nextSettings;
    });

    expect(proposal("lint").textContent).toContain("Needs approval");
    await act(async () => {
      findButton(proposal("lint"), "Approve")!.click();
      await Promise.resolve();
    });
    expect(proposal("lint").textContent).toContain("Approved");
    expect(proposal("lint").textContent).not.toContain("Needs approval");
    expect(findButton(proposal("lint"), "Approve")).toBeUndefined();

    expect(proposal("test").textContent).toContain("Changed in hobotnica.json");
    await act(async () => {
      findButton(proposal("test"), "Approve update")!.click();
      await Promise.resolve();
    });
    expect(proposal("test").textContent).toContain("Approved");
    expect(proposal("test").querySelector('[aria-label="Changes to test"]')).toBeNull();

    await act(async () => {
      findButton(approved("check"), "Remove")!.click();
      await Promise.resolve();
    });
    expect(proposal("check").textContent).toContain("Needs approval");
    expect(findButton(proposal("check"), "Approve")).toBeDefined();
  });

  it("validates timeoutMs and maxConsecutiveFailures inline and disables Approve gate when invalid", async () => {
    expect(parseBoundedVerifyGateInt("", 100, 600_000, "Timeout (ms)").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("   ", 100, 600_000, "Timeout (ms)").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("abc", 100, 600_000, "Timeout (ms)").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("Infinity", 100, 600_000, "Timeout (ms)").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("100.5", 100, 600_000, "Timeout (ms)").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("99", 100, 600_000, "Timeout (ms)").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("600001", 100, 600_000, "Timeout (ms)").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("100", 100, 600_000, "Timeout (ms)")).toEqual({
      ok: true,
      value: 100,
    });
    expect(parseBoundedVerifyGateInt("0", 1, 10, "Max consecutive failures").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("11", 1, 10, "Max consecutive failures").ok).toBe(false);
    expect(parseBoundedVerifyGateInt("10", 1, 10, "Max consecutive failures")).toEqual({
      ok: true,
      value: 10,
    });

    act(() => {
      findButton(container, "Add local gate")!.click();
    });
    const form = container.querySelector('form[aria-label="Local verification gate"]')!;
    const setValue = (id: string, value: string) => {
      const input = form.querySelector<HTMLInputElement>(`#${id}`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    act(() => {
      setValue("verify-gate-name", "smoke");
      setValue("verify-gate-command", "vp run smoke");
      setValue("verify-gate-timeout", "");
      setValue("verify-gate-max-failures", "0");
    });

    const timeoutInput = form.querySelector<HTMLInputElement>("#verify-gate-timeout")!;
    const maxFailuresInput = form.querySelector<HTMLInputElement>("#verify-gate-max-failures")!;
    expect(timeoutInput.getAttribute("aria-invalid")).toBe("true");
    expect(maxFailuresInput.getAttribute("aria-invalid")).toBe("true");
    expect(form.querySelector("#verify-gate-timeout-error")?.textContent).toContain("required");
    expect(form.querySelector("#verify-gate-max-failures-error")?.textContent).toContain(
      "between 1 and 10",
    );
    expect(findButton(form, "Approve gate")!.disabled).toBe(true);
    expect(form.textContent).toContain("fix invalid fields");

    act(() => {
      setValue("verify-gate-timeout", "50");
      setValue("verify-gate-max-failures", "11");
    });
    expect(form.querySelector("#verify-gate-timeout-error")?.textContent).toContain(
      "between 100 and 600000",
    );
    expect(findButton(form, "Approve gate")!.disabled).toBe(true);

    act(() => {
      setValue("verify-gate-timeout", "30000");
      setValue("verify-gate-max-failures", "5");
    });
    expect(form.querySelector("#verify-gate-timeout-error")).toBeNull();
    expect(form.querySelector("#verify-gate-max-failures-error")).toBeNull();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(findButton(form, "Approve gate")!.disabled).toBe(false);
    });
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("resets the copied check icon after 2000 ms", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const copyButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy definition hash for lint"]',
    )!;
    expect(copyButton.getAttribute("data-copied")).toBe("false");

    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(HASH_NEW);
    expect(copyButton.getAttribute("data-copied")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(1_999);
    });
    expect(copyButton.getAttribute("data-copied")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(copyButton.getAttribute("data-copied")).toBe("false");
  });
});
