import type { WireServerConfig } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../state/serverConfigReducer.ts";
import { LocalMediaEmbed } from "./LocalMediaEmbed.tsx";

describe("LocalMediaEmbed", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("retries a rejected media mint on reconnect and stops listening after recovery", async () => {
    const subscribe = useCockpitStore.subscribe;
    const onUpdate = vi.fn();
    vi.spyOn(useCockpitStore, "subscribe").mockImplementation((listener) =>
      subscribe((state, previous) => {
        onUpdate();
        listener(state, previous);
      }),
    );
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
    onUpdate.mockClear();
    await reconnect();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(mintMarkdownMediaUrls).toHaveBeenCalledTimes(2);
  });

  it("renders video and audio as clickable open chips without minting URLs or media elements", async () => {
    const mintMarkdownMediaUrls = vi.fn();
    const openInEditor = vi.fn(async () => undefined);
    const setConfig = (patch: Partial<WireServerConfig>) =>
      useCockpitStore.setState({
        serverConfig: {
          ...createInitialServerConfigState(),
          config: patch as WireServerConfig,
        },
      });
    useCockpitStore.setState({
      connectionState: "connected",
      mintMarkdownMediaUrls,
      openInEditor,
    });
    setConfig({
      availableEditors: ["vscode", "file-manager"],
      shellRevealInFileManager: true,
    });
    await act(async () => {
      root.render(
        <div>
          <LocalMediaEmbed
            threadId="thread-av"
            messageId="msg-av"
            path="/work/demo.mp4"
            alt="Demo clip"
            mediaKind="video"
            streaming={false}
          />
          <LocalMediaEmbed
            threadId="thread-av"
            messageId="msg-av"
            path="/work/note.wav"
            alt=""
            mediaKind="audio"
            streaming={false}
          />
        </div>,
      );
    });
    expect(mintMarkdownMediaUrls).not.toHaveBeenCalled();
    expect(container.querySelector("video,audio")).toBeNull();
    const videoButton = container.querySelector<HTMLButtonElement>(
      'button[title="/work/demo.mp4"]',
    );
    const audioButton = container.querySelector<HTMLButtonElement>(
      'button[title="/work/note.wav"]',
    );
    expect(videoButton?.textContent).toBe("Demo clip");
    expect(audioButton?.textContent).toBe("audio");

    act(() => videoButton?.click());
    expect(openInEditor).toHaveBeenLastCalledWith({
      editor: "file-manager",
      cwd: "/work/demo.mp4",
      reveal: true,
    });

    setConfig({ availableEditors: ["vscode", "file-manager"] });
    act(() => audioButton?.click());
    expect(openInEditor).toHaveBeenLastCalledWith({
      editor: "file-manager",
      cwd: "/work/note.wav",
    });

    setConfig({ availableEditors: ["vscode"] });
    act(() => videoButton?.click());
    expect(openInEditor).toHaveBeenLastCalledWith({
      editor: "vscode",
      cwd: "/work/demo.mp4",
    });
  });
});
