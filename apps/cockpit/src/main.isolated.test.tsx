import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "./state/cockpitStore.ts";

const app = vi.hoisted(() => ({ loads: 0 }));
const mounted = vi.hoisted(() => ({ root: null as Root | null }));

vi.mock("./App.tsx", () => {
  app.loads += 1;
  return { App: () => <div data-testid="workspace" /> };
});
vi.mock("react-dom/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom/client")>();
  return {
    ...actual,
    createRoot: (...args: Parameters<typeof actual.createRoot>) =>
      (mounted.root = actual.createRoot(...args)),
  };
});

afterEach(() => {
  act(() => mounted.root?.unmount());
  document.body.replaceChildren();
});

it("fetches the workspace only once the visitor is signed in", async () => {
  const container = document.createElement("div");
  container.id = "root";
  document.body.appendChild(container);
  useCockpitStore.setState({ initialize: vi.fn(() => new Promise<never>(() => undefined)) });

  const settle = () => act(async () => void (await vi.dynamicImportSettled()));
  await act(async () => void (await import("./main.tsx")));
  await settle();
  expect(container.querySelector('[data-auth-gate="connecting"]')).not.toBeNull();
  expect(app.loads).toBe(0);

  act(() => useCockpitStore.setState({ authStatus: "unauthenticated" }));
  await settle();
  expect(app.loads).toBe(0);

  act(() => useCockpitStore.setState({ authStatus: "authenticated" }));
  await settle();
  expect(app.loads).toBe(1);
  expect(container.querySelector('[data-testid="workspace"]')).not.toBeNull();
});
