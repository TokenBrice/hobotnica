import { act } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { setNativeValue, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { AuthGate } from "./AuthGate.tsx";
import { AuthTokenForm } from "./AuthTokenForm.tsx";

describe("AuthTokenForm Loopback Airlock", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("points to the local owner token file and the terminal sign-in command", () => {
    const form = renderToStaticMarkup(<AuthTokenForm />);
    expect(form).toContain('placeholder="Paste local owner token"');
    expect(form).toContain("secrets/owner-token.bin in your Hobotnica data directory");
    expect(form).toContain(">hobotnica open</code>");
    expect(form).toContain("LOOPBACK AIRLOCK");
    expect(form).toContain("ZERO PHONE-HOME · LOCAL LOOPBACK ONLY");
    expect(form).toContain(window.location.hostname || "localhost");
    expect(form).toContain('data-auth-airlock="vault"');
    expect(form).toContain('data-airlock-seal="true"');
  });

  it("renders SynapticOctopusMark posture, submits token, toggles visibility, and localizes into Serbian", async () => {
    const signInWithToken = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ lastError: null, signInWithToken });

    act(() => {
      root.render(<AuthTokenForm />);
    });

    const crest = container.querySelector<SVGSVGElement>("svg[data-posture]");
    expect(crest?.getAttribute("data-posture")).toBe("nominal");

    const tokenInput = container.querySelector<HTMLInputElement>("#cockpit-owner-token")!;
    expect(tokenInput.type).toBe("password");
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show token"]',
    )!;
    act(() => toggleBtn.click());
    expect(tokenInput.type).toBe("text");

    act(() => setNativeValue(tokenInput, "  secret-owner-token  "));
    const formEl = container.querySelector("form")!;
    await act(async () => {
      formEl.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(signInWithToken).toHaveBeenCalledWith("secret-owner-token");

    act(() => {
      useCockpitStore.setState({ lastError: "Invalid token" });
    });
    expect(
      container.querySelector<SVGSVGElement>("svg[data-posture]")?.getAttribute("data-posture"),
    ).toBe("collision");

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(container.textContent).toContain("ЛОКАЛНА КОМОРА");
    expect(container.textContent).toContain("БЕЗ СПОЉНИХ ПОЗИВА · САМО ЛОКАЛНИ ПРИСТУП");

    await act(async () => {
      await setLanguage("en");
    });
  });

  it("keeps AuthGate connecting card lightweight with loopback airlock header", () => {
    useCockpitStore.setState({
      authStatus: "unknown",
      initialize: vi.fn().mockResolvedValue({ authenticated: false, mode: "local" }),
    });
    act(() => {
      root.render(
        <AuthGate>
          <div>App</div>
        </AuthGate>,
      );
    });
    expect(container.querySelector('[data-auth-gate="connecting"]')).not.toBeNull();
    expect(container.textContent).toContain("LOOPBACK AIRLOCK");
    expect(container.textContent).toContain(window.location.hostname || "localhost");
    expect(container.textContent).toContain("Connecting to local orchestration server...");
  });

  it("gives AuthGate and AuthTokenForm vertical scroll containers for zoomed viewports", () => {
    useCockpitStore.setState({
      authStatus: "unknown",
      initialize: vi.fn().mockResolvedValue(null),
    });
    act(() => {
      root.render(
        <AuthGate>
          <div>App</div>
        </AuthGate>,
      );
    });
    const unknownScroller = container.firstElementChild as HTMLElement;
    expect(unknownScroller.className).toContain("overflow-y-auto");
    expect(unknownScroller.className).toContain("overflow-x-hidden");
    expect(unknownScroller.firstElementChild?.className).toContain("min-h-full");

    act(() => {
      root.render(<AuthTokenForm />);
    });
    const formScroller = container.firstElementChild as HTMLElement;
    expect(formScroller.className).toContain("overflow-y-auto");
    expect(formScroller.className).toContain("overflow-x-hidden");
    expect(formScroller.firstElementChild?.className).toContain("min-h-full");
  });

  it.each([
    {
      host: "localhost:5833",
      hostname: "localhost",
      expectedHost: "localhost",
      expectedEndpoint: "localhost:5833",
    },
    {
      host: "[::1]:3873",
      hostname: "[::1]",
      expectedHost: "[::1]",
      expectedEndpoint: "[::1]:3873",
    },
    {
      host: "127.0.0.1:3873",
      hostname: "127.0.0.1",
      expectedHost: "127.0.0.1",
      expectedEndpoint: "127.0.0.1:3873",
    },
    { host: "", hostname: "", expectedHost: "localhost", expectedEndpoint: "localhost" },
  ])(
    "displays the true runtime loopback host ($hostname) in both AuthGate and AuthTokenForm",
    ({ host, hostname, expectedHost, expectedEndpoint }) => {
      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...originalLocation, host, hostname },
      });
      try {
        useCockpitStore.setState({
          authStatus: "unknown",
          initialize: vi.fn().mockResolvedValue({ authenticated: false, mode: "local" }),
        });
        act(() => {
          root.render(
            <AuthGate>
              <div>App</div>
            </AuthGate>,
          );
        });
        expect(container.textContent).toContain(expectedHost);
        if (expectedHost !== "127.0.0.1") {
          expect(container.textContent).not.toContain("127.0.0.1");
        }

        act(() => {
          root.render(<AuthTokenForm />);
        });
        expect(container.querySelector(".airlock-endpoint")?.textContent).toBe(expectedEndpoint);
        expect(container.querySelector(".airlock-seal-host")?.textContent).toBe(expectedHost);
        if (expectedHost !== "127.0.0.1") {
          expect(container.textContent).not.toContain("127.0.0.1");
        }
      } finally {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: originalLocation,
        });
      }
    },
  );
});
