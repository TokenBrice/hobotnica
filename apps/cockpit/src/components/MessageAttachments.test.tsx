import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { MessageAttachments } from "./MessageAttachments.tsx";

describe("MessageAttachments", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));
  const images = ["a", "b"].map((id) => ({
    type: "image" as const,
    id,
    name: id + ".png",
    mimeType: "image/png" as const,
    sizeBytes: 10,
  }));

  it("refreshes expired gallery entries and keeps the clicked image selected", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100);
    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({ relativeUrl: "/old", expiresAt: 200 })
      .mockResolvedValueOnce({ relativeUrl: "/b", expiresAt: 9000 })
      .mockResolvedValueOnce({ relativeUrl: "/fresh", expiresAt: 9000 });
    useCockpitStore.setState({ mintAssetUrl });
    const open = vi.fn();
    await act(async () =>
      root.render(<MessageAttachments attachments={images} onOpenImage={open} />),
    );
    vi.setSystemTime(201);
    await act(async () => container.querySelectorAll("button")[1]!.click());
    expect(open).toHaveBeenCalledWith(
      [
        { src: "/fresh", name: "a.png" },
        { src: "/b", name: "b.png" },
      ],
      1,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/fresh");
    expect(mintAssetUrl).toHaveBeenCalledTimes(3);
  });

  it("reports a failed refresh without opening a different image", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100);
    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({ relativeUrl: "/a", expiresAt: 9000 })
      .mockResolvedValueOnce({ relativeUrl: "/expired", expiresAt: 200 })
      .mockRejectedValueOnce(new Error("refresh failed"));
    const setLastError = vi.fn();
    useCockpitStore.setState({ mintAssetUrl, setLastError });
    const open = vi.fn();
    await act(async () =>
      root.render(<MessageAttachments attachments={images} onOpenImage={open} />),
    );
    vi.setSystemTime(201);
    await act(async () => container.querySelectorAll("button")[1]!.click());
    expect(open).not.toHaveBeenCalled();
    expect(setLastError).toHaveBeenCalledWith("refresh failed");
  });

  it("offers a failed mint for retry and retries a broken thumbnail only once", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100);
    const mintAssetUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ relativeUrl: "/broken", expiresAt: 9000 })
      .mockResolvedValue({ relativeUrl: "/replacement", expiresAt: 9000 });
    useCockpitStore.setState({ mintAssetUrl });
    const open = vi.fn();
    await act(async () =>
      root.render(<MessageAttachments attachments={images.slice(0, 1)} onOpenImage={open} />),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(open).toHaveBeenCalledWith([{ src: "/broken", name: "a.png" }], 0);
    const fail = () =>
      act(async () => {
        container.querySelector("img")!.dispatchEvent(new Event("error"));
      });
    await fail();
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/replacement");
    await fail();
    expect(mintAssetUrl).toHaveBeenCalledTimes(3);
    expect(container.querySelector("img")).toBeNull();
  });
});
