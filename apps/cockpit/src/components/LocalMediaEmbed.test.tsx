import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { LocalMediaEmbed } from "./LocalMediaEmbed.tsx";

describe("LocalMediaEmbed", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("retries a rejected media mint on reconnect and keeps the recovered URL", async () => {
    const path = "/work/reconnect.png";
    const relativeUrl = "/api/assets/recovered/reconnect.png";
    const mintMarkdownMediaUrls = vi
      .fn()
      .mockRejectedValueOnce(new Error("WebSocket disconnected"))
      .mockResolvedValueOnce([{ path, relativeUrl, expiresAt: Date.now() + 60_000 }]);
    useCockpitStore.setState({ connectionState: "connected", mintMarkdownMediaUrls });
    await act(async () => {
      root.render(
        <LocalMediaEmbed
          threadId="thread-reconnect"
          messageId="message-reconnect"
          path={path}
          alt="Reconnect"
          mediaKind="image"
          streaming={false}
        />,
      );
    });
    expect(container.textContent).toBe("Reconnect");
    expect(mintMarkdownMediaUrls).toHaveBeenCalledTimes(1);
    const reconnect = () =>
      act(async () => {
        useCockpitStore.setState({ connectionState: "reconnecting" });
        useCockpitStore.setState({ connectionState: "connected" });
      });
    await reconnect();
    expect(container.querySelector("img")?.getAttribute("src")).toBe(relativeUrl);
    await reconnect();
    expect(mintMarkdownMediaUrls).toHaveBeenCalledTimes(2);
  });
});
