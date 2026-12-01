import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { LocalMediaEmbed } from "./LocalMediaEmbed.tsx";

it("retries a rejected media mint on reconnect and keeps the recovered URL", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const path = "/work/reconnect.png";
  const relativeUrl = "/api/assets/recovered/reconnect.png";
  const mintMarkdownMediaUrls = vi
    .fn()
    .mockRejectedValueOnce(new Error("WebSocket disconnected"))
    .mockResolvedValueOnce([{ path, relativeUrl, expiresAt: Date.now() + 60_000 }]);
  const previous = useCockpitStore.getState();
  useCockpitStore.setState({ connectionState: "connected", mintMarkdownMediaUrls });
  try {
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
  } finally {
    act(() => root.unmount());
    useCockpitStore.setState({
      connectionState: previous.connectionState,
      mintMarkdownMediaUrls: previous.mintMarkdownMediaUrls,
    });
  }
});
