import type {
  WireAssetCreateMarkdownMediaUrlsInput,
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { loadWordsMarkdown } from "../markdown/wordsBridge.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { commandOutputKey } from "../state/store/commandOutput.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  findButtonByText,
  makeProject,
  makeProjection,
  makeThreadShell,
  T0,
  T0_MS,
  T1,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { mockResizeObserver } from "../testUtils/mockResizeObserver.ts";
import { CommandRow } from "./CommandRow.tsx";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { LocalMediaEmbed } from "./LocalMediaEmbed.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { MermaidDiagram } from "./MermaidDiagram.tsx";
import type { QuoteTarget } from "./quoteExcerpt.ts";
import { Timeline } from "./Timeline.tsx";
import { UnifiedDiffView } from "./UnifiedDiffView.tsx";

const THREAD_ID = "thread-i18n-timeline";
const DEST_THREAD_ID = "thread-i18n-dest";

function baseItem(id: string, ordinal: number) {
  return {
    id,
    threadId: THREAD_ID,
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

function projectRow(item: WireOrchestrationV2TurnItem): WireOrchestrationV2ProjectedTurnItem {
  return {
    position: item.ordinal,
    visibility: "local",
    sourceThreadId: THREAD_ID,
    sourceItemId: item.id,
    item,
  };
}

function makeTimelineProjection(
  rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>,
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    THREAD_ID,
    { turnItems: rows.map((entry) => entry.item), visibleTurnItems: rows, updatedAt: T1 },
    { title: "Parser investigation", branch: "feat/i18n", projectId: "proj-alpha", updatedAt: T1 },
  );
}

describe("Timeline domain Serbian Cyrillic localization", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(async () => {
    await act(async () => {
      await setLanguage("en");
    });
  });

  it("switches mounted Timeline chrome, plurals, and open QuoteIntoDraft picker live while preserving raw content and quote payload", async () => {
    const observer = mockResizeObserver();
    try {
      await loadWordsMarkdown();
      const userRow = projectRow({
        ...baseItem("u-1", 0),
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: "msg-u-1",
        inputIntent: "steer",
        freshContext: true,
        text: "Original English prompt untouched",
        attachments: [],
      });
      const cmdRows = [1, 2, 3].map((idx) =>
        projectRow({
          ...baseItem(`c-${idx}`, idx),
          type: "command_execution",
          title: null,
          input: `git status --short #${idx}`,
          exitCode: 0,
        }),
      );
      const assistantRow = projectRow({
        ...baseItem("a-1", 4),
        type: "assistant_message",
        messageId: "msg-a-1",
        text: "Assistant prose stays intact.\n\n```ts\nconst rawCode = 42;\n```",
        streaming: false,
        startedAt: T0,
        completedAt: T1,
        updatedAt: T1,
        attachments: [],
      } as WireOrchestrationV2TurnItem);

      const rows = [userRow, ...cmdRows, assistantRow];
      const targets: ReadonlyArray<QuoteTarget> = [
        {
          threadId: DEST_THREAD_ID,
          projectId: "proj-beta",
          pane: 2,
          title: "Release notes",
          project: "Beta",
          branch: "main",
        },
      ];
      const state = useCockpitStore.getState();
      useCockpitStore.setState({
        activeThreadId: THREAD_ID,
        workspace: {
          order: [THREAD_ID, DEST_THREAD_ID],
          recent: [THREAD_ID, DEST_THREAD_ID],
          count: 2,
          focus: false,
          replacement: null,
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          hasMoreHistory: true,
          projection: makeTimelineProjection(rows),
        },
        shell: {
          ...state.shell,
          projectsById: {
            "proj-alpha": makeProject({ id: "proj-alpha", title: "Alpha" }),
            "proj-beta": makeProject({ id: "proj-beta", title: "Beta" }),
          },
          threadsById: {
            [THREAD_ID]: makeThreadShell(THREAD_ID, {
              projectId: "proj-alpha",
              title: "Parser investigation",
              branch: "feat/i18n",
            }),
            [DEST_THREAD_ID]: makeThreadShell(DEST_THREAD_ID, {
              projectId: "proj-beta",
              title: "Release notes",
              branch: "main",
            }),
          },
        },
      } as Partial<ReturnType<typeof useCockpitStore.getState>>);

      act(() => {
        root.render(
          <Timeline
            threadId={THREAD_ID}
            onOpenImage={vi.fn()}
            quoteTargets={targets}
            onQuoteTarget={vi.fn()}
          />,
        );
      });

      expect(container.querySelector('[role="region"]')?.getAttribute("aria-label")).toBe(
        "Thread history",
      );
      expect(container.textContent).toContain("Load earlier history");
      expect(container.textContent).toContain("Operator");
      expect(container.textContent).toContain("Ran 3 commands");
      expect(container.textContent).toContain("Worked 5m 00s");

      // Open QuoteIntoDraft picker in English, then switch language while mounted.
      const quoteTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Quote into another draft"]',
      )!;
      act(() => quoteTrigger.click());
      expect(container.textContent).toContain("Whole reply");
      expect(container.textContent).toContain("Code · ts · 1 line");

      await act(async () => {
        await setLanguage("sr-Cyrl");
      });

      expect(container.querySelector('[role="region"]')?.getAttribute("aria-label")).toBe(
        "Историја нити",
      );
      expect(container.textContent).toContain("Учитај ранију историју");
      expect(container.textContent).toContain("Оператор");
      expect(container.textContent).toContain("прекид и поновно покретање");
      expect(container.textContent).toContain("нов контекст");
      expect(container.textContent).toContain("Извршене 3 команде");
      expect(container.textContent).toContain("Рад: 5m 00s");
      expect(container.textContent).toContain("Цео одговор");
      expect(container.textContent).toContain("Код · ts · 1 ред");
      expect(container.textContent).toContain("Окно 2");
      expect(container.textContent).toContain("Други пројекат");
      expect(container.textContent).toContain("Додаје се у нацрт. Ништа се не шаље.");

      // Untrusted user/assistant/project text and quote payload remain verbatim intact.
      expect(container.textContent).toContain("Original English prompt untouched");
      expect(container.textContent).toContain("Assistant prose stays intact.");
      expect(container.textContent).toContain("const rawCode = 42;");
      const preview = container.querySelector("section.quote-into pre")!.textContent!;
      expect(preview).toContain("> From Alpha / Parser investigation (feat/i18n)");
      expect(preview).toContain("> Assistant prose stays intact.");

      // Switching back to English restores exact source strings.
      await act(async () => {
        await setLanguage("en");
      });
      expect(container.querySelector('[role="region"]')?.getAttribute("aria-label")).toBe(
        "Thread history",
      );
      expect(container.textContent).toContain("Ran 3 commands");
      expect(container.textContent).toContain("Code · ts · 1 line");
    } finally {
      observer.restore();
    }
  });

  it("switches mounted CommandRow and CommandRowExpanded labels while keeping raw server errors and command output intact", async () => {
    await import("./CommandRowExpanded.tsx");
    const cmdItem: WireOrchestrationV2TurnItem = {
      ...baseItem("cmd-1", 0),
      type: "command_execution",
      status: "failed",
      title: null,
      input: "echo raw_command_arg",
      exitCode: 2,
    };
    const errorItem: WireOrchestrationV2TurnItem = {
      ...baseItem("err-1", 1),
      type: "error",
      status: "failed",
      title: "ProviderError",
      failure: {
        class: "usage_limit",
        code: "E_RATE",
        message: "Server raw rate limit details",
        retryable: true,
        verificationUrl: "https://example.com/verify",
      },
      retry: {
        attempt: 2,
        maxAttempts: 5,
        retryDelayMs: 3_000,
      },
    };

    useCockpitStore.setState((state) => ({
      commandOutputsByItemId: {
        ...state.commandOutputsByItemId,
        [commandOutputKey(THREAD_ID, "cmd-1")]: {
          itemId: "cmd-1",
          threadId: THREAD_ID,
          text: "RAW_STDOUT_LINE",
          truncated: true,
          droppedLines: 21,
          running: false,
        },
      },
    }));

    act(() => {
      root.render(
        <div>
          <CommandRow threadId={THREAD_ID} item={cmdItem} onOpenImage={vi.fn()} />
          <CommandRow threadId={THREAD_ID} item={errorItem} onOpenImage={vi.fn()} />
        </div>,
      );
    });

    const cmdBtn = findButtonByText(container, "echo raw_command_arg")!;
    await act(async () => {
      cmdBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Fail · exit 2");
    expect(container.textContent).toContain("Earlier 21 lines truncated · showing live tail");
    expect(container.textContent).toContain("Verify account");

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });

    expect(container.textContent).toContain("Неуспех · излаз 2");
    expect(container.textContent).toContain("Ранији 21 ред је скраћен · приказ краја уживо");
    expect(container.textContent).toContain("Копирај ком.");
    expect(container.textContent).toContain("Прелом");
    expect(container.textContent).toContain("Копирај излаз");
    expect(container.textContent).toContain("покушај 2/5");
    expect(container.textContent).toContain("Потврди налог");
    // Raw command, stdout, and server error stay verbatim.
    expect(container.textContent).toContain("echo raw_command_arg");
    expect(container.textContent).toContain("RAW_STDOUT_LINE");
    expect(container.textContent).toContain("Server raw rate limit details");
  });

  it("switches MarkdownContent, MermaidDiagram, UnifiedDiffView, ImageLightbox, and LocalMediaEmbed live without altering source data", async () => {
    await loadWordsMarkdown();
    const mintMarkdownMediaUrls = vi.fn(async ({ paths }: WireAssetCreateMarkdownMediaUrlsInput) =>
      paths.map((path) => ({
        path,
        relativeUrl: "/api/assets/i18n/clip.webm",
        expiresAt: T0_MS + 60_000,
      })),
    );
    useCockpitStore.setState({ connectionState: "connected", mintMarkdownMediaUrls });

    const longCode = Array.from({ length: 42 }, (_, idx) => `raw_line_${idx + 1}();`).join("\n");
    const indentedCode = longCode
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n");
    const markdown = ["- [x] Keep task text", "  ```ts", indentedCode, "  ```"].join("\n");
    const hugeDiff = [
      "@@ -1,122 +1,122 @@",
      ...Array.from({ length: 122 }, (_, idx) => `+diff_line_${idx + 1}`),
    ].join("\n");

    await act(async () => {
      root.render(
        <div>
          <MarkdownContent markdown={markdown} />
          <MermaidDiagram source="invalid-mermaid-source %%%" />
          <UnifiedDiffView diffStr={hugeDiff} fileName="src/sample.ts" />
          <ImageLightbox
            images={[
              { src: "/a.png", name: "photo-a.png", sourcePath: "/work/photo-a.png" },
              { src: "/b.png", name: "photo-b.png" },
            ]}
            initialIndex={0}
            onClose={vi.fn()}
            onOpenInEditor={vi.fn()}
          />
          <LocalMediaEmbed
            threadId={THREAD_ID}
            messageId="msg-media"
            path="/work/clip.webm"
            mediaKind="video"
            alt=""
            streaming={false}
          />
        </div>,
      );
      await import("pele/lazy");
      for (let step = 0; step < 8; step += 1) {
        await Promise.resolve();
      }
    });

    expect(container.querySelector('input[type="checkbox"]')?.getAttribute("aria-label")).toBe(
      "Completed task",
    );
    expect(container.textContent).toContain("Show all 42 lines");
    expect(container.textContent).toContain("Show full diff (123 lines)");
    expect(container.textContent).toContain("Open in editor");
    expect(container.querySelector("video")?.getAttribute("aria-label")).toBe("video");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Mermaid render failed: Unrecognized Mermaid diagram syntax.",
    );

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });

    expect(container.querySelector('input[type="checkbox"]')?.getAttribute("aria-label")).toBe(
      "Завршен задатак",
    );
    expect(container.textContent).toContain("42 реда");
    expect(container.textContent).toContain("Прикажи све (42 реда)");
    expect(container.textContent).toContain("Прикажи све разлике (123 реда)");
    expect(container.textContent).toContain("Преузми");
    expect(container.textContent).toContain("Отвори у уређивачу");
    expect(container.querySelector("video")?.getAttribute("aria-label")).toBe("видео");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Приказ Mermaid дијаграма није успео: Непрепозната синтакса Mermaid дијаграма.",
    );

    // Source code, diff content, filenames, and Mermaid source stay verbatim.
    expect(container.textContent).toContain("Keep task text");
    expect(container.textContent).toContain("raw_line_1();");
    expect(container.textContent).toContain("diff_line_1");
    expect(container.textContent).toContain("photo-a.png");
    expect(container.textContent).toContain("invalid-mermaid-source %%%");
  });

  it("localizes expanded tool groups and running command tags live without replacing timeline items, while preserving raw mode and explicit colliding labels", async () => {
    const observer = mockResizeObserver();
    try {
      const rows: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem> = [
        projectRow({
          ...baseItem("dyn-cap", 0),
          type: "dynamic_tool",
          title: "hobotnica.orchestrator_capabilities",
          toolName: "hobotnica.orchestrator_capabilities",
          input: undefined,
        }),
        projectRow({
          ...baseItem("dyn-wait", 1),
          type: "dynamic_tool",
          title: "hobotnica-direct.hobotnica_thread_wait",
          toolName: "hobotnica-direct.hobotnica_thread_wait",
          input: undefined,
        }),
        projectRow({
          ...baseItem("dyn-read", 2),
          type: "dynamic_tool",
          title: "hobotnica_thread_read",
          toolName: "hobotnica_thread_read",
          input: { path: "/repo/completed" },
        }),
        projectRow({
          ...baseItem("dyn-explicit-collide", 3),
          type: "dynamic_tool",
          title: "Checked model capabilities",
          toolName: "custom_probe",
          input: undefined,
        }),
        projectRow({
          ...baseItem("dyn-status-collide", 4),
          type: "dynamic_tool",
          title: "completed",
          toolName: "custom_status_probe",
          input: { path: "/repo/failed" },
        }),
        projectRow({
          ...baseItem("cmd-running", 5),
          type: "command_execution",
          status: "running",
          completedAt: null,
          title: null,
          input: "completed --short",
        }),
      ];

      const state = useCockpitStore.getState();
      const projection = makeTimelineProjection(rows);
      useCockpitStore.setState({
        activeThreadId: THREAD_ID,
        uiPrefs: { ...state.uiPrefs, showRawDelegationTools: false },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: THREAD_ID,
          projection,
        },
        shell: {
          ...state.shell,
          projectsById: {
            "proj-alpha": makeProject({
              id: "proj-alpha",
              title: "Alpha",
              workspaceRoot: "/repo",
            }),
          },
          threadsById: {
            [THREAD_ID]: makeThreadShell(THREAD_ID, {
              projectId: "proj-alpha",
              title: "Parser investigation",
              branch: "feat/i18n",
            }),
          },
        },
      } as Partial<ReturnType<typeof useCockpitStore.getState>>);

      act(() => {
        root.render(<Timeline threadId={THREAD_ID} onOpenImage={vi.fn()} />);
      });

      const groupBtn = findButtonByText(container, "Ran 5 actions")!;
      expect(groupBtn).toBeTruthy();
      act(() => groupBtn.click());

      const readDynamicRowLabels = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-signal="tool"]')).map(
          (button) => button.textContent ?? "",
        );

      expect(readDynamicRowLabels()).toEqual([
        "Checked model capabilities",
        "Waited for thread",
        "Read thread · completed",
        "Checked model capabilities",
        "completed · failed",
      ]);
      expect(container.textContent).toContain("TOOL_RUN · completed");
      expect(container.textContent).toContain("completed --short");

      // Switch to Serbian live without replacing the mounted projection or timeline items.
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });

      expect(useCockpitStore.getState().activeThread.projection).toBe(projection);
      expect(container.textContent).toContain("Извршено 5 радњи");
      expect(readDynamicRowLabels()).toEqual([
        "Проверене могућности модела",
        "Сачекана нит",
        "Прочитана нит · completed",
        "Checked model capabilities",
        "completed · failed",
      ]);
      expect(container.textContent).toContain("АЛАТ · completed");
      expect(container.textContent).toContain("completed --short");
      expect(container.textContent).not.toContain("TOOL_RUN");

      // Enabling raw mode in Serbian shows raw MCP tool identifiers verbatim.
      act(() => {
        useCockpitStore.setState((current) => ({
          uiPrefs: { ...current.uiPrefs, showRawDelegationTools: true },
        }));
      });
      expect(readDynamicRowLabels()).toEqual([
        "hobotnica.orchestrator_capabilities",
        "hobotnica-direct.hobotnica_thread_wait",
        "hobotnica_thread_read",
        "Checked model capabilities",
        "completed",
      ]);

      // Disabling raw mode and switching back to English restores English generated labels.
      act(() => {
        useCockpitStore.setState((current) => ({
          uiPrefs: { ...current.uiPrefs, showRawDelegationTools: false },
        }));
      });
      await act(async () => {
        await setLanguage("en");
      });
      const restoredGroupBtn = findButtonByText(container, "Ran 5 actions")!;
      if (restoredGroupBtn.getAttribute("aria-expanded") !== "true") {
        act(() => restoredGroupBtn.click());
      }
      expect(readDynamicRowLabels()).toEqual([
        "Checked model capabilities",
        "Waited for thread",
        "Read thread · completed",
        "Checked model capabilities",
        "completed · failed",
      ]);
      expect(container.textContent).toContain("TOOL_RUN · completed");
    } finally {
      observer.restore();
    }
  });
});
