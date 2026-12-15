import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2UserInputQuestion,
  WireProviderStatus,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  extractHtmlRenderMeta,
  hasBlockingModal,
  isImeKeyEvent,
  isImeOrEditableKeyEvent,
  parseBuiltinSlashCommand,
  parseMarkdownLinkTarget,
  resolveComposerSendIntent,
} from "./cockpitHelpers.ts";
import {
  buildSecretRequestAnswerPayload,
  buildUserInputAnswersPayload,
  createInitialQuestionDrafts,
  validateQuestionDrafts,
} from "./questionDrafts.ts";
import {
  buildCockpitHtmlRenderShortcutsMessage,
  isForwardedCockpitShortcut,
  parseHtmlRenderBridgeMessage,
} from "./htmlRenderBridge.ts";
import {
  PERSISTENCE_KEYS,
  readCockpitUiPrefs,
  readPersistedUiPrefs,
  writeCockpitUiPrefs,
  type StorageLike,
} from "./localPersistence.ts";
import { handleModalFocusTrap } from "./modalFocusTrap.ts";
import { pickDefaultModelSelection } from "./modelSelection.ts";
import { resolveEffectiveDefaultRuntimeMode } from "./providerOptions.ts";
import { createInitialShellState, type ShellState } from "./shellReducer.ts";
import { CODEX_SOL_THREAD, makeThreadShell } from "../testUtils/cockpitDataFixtures.ts";

const T0 = "2026-11-27T10:00:00.000Z";

function makeThread(
  id: string,
  pendingOperatorActionCount: number,
  updatedAt: string,
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(id, {
    ...CODEX_SOL_THREAD,
    pendingOperatorActionCount,
    updatedAt,
  });
}

describe("cockpitHelpers", () => {
  it("hydrates initial answers, validates required questions, and builds answers payloads", () => {
    const questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion> = [
      {
        id: "q-scope",
        header: "Scope",
        question: "Pick target",
        initialAnswer: "cockpit",
        options: [
          { label: "Cockpit", value: "cockpit", description: "UI app" },
          { label: "Server", value: "server", description: "Backend" },
        ],
      },
      {
        id: "q-checks",
        header: "Checks",
        question: "Select checks",
        multiSelect: true,
        required: true,
        options: [
          { label: "Typecheck", value: "tc", description: "tsgo" },
          { label: "Lint", value: "lint", description: "oxlint" },
        ],
      },
      {
        id: "q-notes",
        header: "Notes",
        question: "Optional notes",
        required: false,
        options: [],
      },
    ];

    const initial = createInitialQuestionDrafts(questions);
    expect(initial["q-scope"]).toEqual({ selected: ["cockpit"], customText: "" });
    expect(validateQuestionDrafts(questions, initial)).toEqual(["q-checks"]);

    const completed = {
      ...initial,
      "q-checks": { selected: ["tc", "lint"], customText: "smoke" },
    };
    expect(validateQuestionDrafts(questions, completed)).toEqual([]);
    expect(buildUserInputAnswersPayload(questions, completed)).toEqual({
      "q-scope": "cockpit",
      "q-checks": ["tc", "lint", "smoke"],
    });

    // Optional or message-mode multi-select questions emit [] when none selected so server records "None selected".
    const multiQuestions: ReadonlyArray<WireOrchestrationV2UserInputQuestion> = [
      {
        id: "q-opt-multi",
        header: "Optional Multi",
        question: "Pick optional extras",
        multiSelect: true,
        required: false,
        options: [{ label: "A", value: "a", description: "Option A" }],
      },
      {
        id: "q-msg-multi",
        header: "Message Multi",
        question: "Pick message-mode options",
        multiSelect: true,
        options: [{ label: "B", value: "b", description: "Option B" }],
      },
    ];
    const emptyDrafts = createInitialQuestionDrafts(multiQuestions);
    expect(buildUserInputAnswersPayload(multiQuestions, emptyDrafts)).toEqual({
      "q-opt-multi": [],
    });
    expect(
      buildUserInputAnswersPayload(multiQuestions, emptyDrafts, { responseMode: "message" }),
    ).toEqual({
      "q-opt-multi": [],
      "q-msg-multi": [],
    });
  });

  it("builds single-secret and multi-field secret payloads without dropping non-secret fields", () => {
    expect(buildSecretRequestAnswerPayload({}, "  ", {})).toBeNull();
    expect(buildSecretRequestAnswerPayload({}, "tok-123", {})).toEqual({
      type: "save",
      secret: "tok-123",
    });

    const multi = {
      fields: [
        { name: "email", label: "Email", secret: false },
        { name: "password", label: "Password", secret: true },
      ],
    };
    expect(buildSecretRequestAnswerPayload(multi, "", { email: "dev@example.com" })).toBeNull();
    expect(
      buildSecretRequestAnswerPayload(multi, "", {
        email: "dev@example.com",
        password: "s3cr3t",
      }),
    ).toEqual({
      type: "save",
      values: { email: "dev@example.com", password: "s3cr3t" },
    });
  });

  it("validates HtmlRenderFrame bridge messages and rejects unsafe URLs or shortcuts", () => {
    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        id: "req-1",
        method: "ui/open-link",
        params: { url: "https://hobotnica.dev/docs" },
      }),
    ).toEqual({
      kind: "open-link",
      url: "https://hobotnica.dev/docs",
      rpcId: "req-1",
    });

    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        id: "req-bad",
        method: "ui/open-link",
        params: { url: "javascript:alert(1)" },
      }),
    ).toBeNull();

    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 99999 },
      }),
    ).toEqual({ kind: "size-changed", height: 4000 });

    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        method: "hobotnica/notifications/open-image",
        params: {
          src: "/api/assets/tok/chart.png",
          name: "Chart",
          images: [{ src: "/api/assets/tok/chart.png", name: "Chart" }],
          index: 0,
        },
      }),
    ).toEqual({
      kind: "open-image",
      images: [{ src: "/api/assets/tok/chart.png", name: "Chart" }],
      index: 0,
    });

    // External http(s) URLs must be rejected by lightbox image sanitization to prevent untrusted GETs.
    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        method: "hobotnica/notifications/open-image",
        params: {
          src: "https://evil.example/tracker.png",
          name: "Tracker",
        },
      }),
    ).toBeNull();
    expect(
      parseHtmlRenderBridgeMessage({
        type: "open-image",
        src: "http://127.0.0.1:9999/internal.png",
        name: "Internal",
      }),
    ).toBeNull();
    expect(
      parseHtmlRenderBridgeMessage({
        type: "open-image",
        src: "data:image/png;base64,iVBORw0KGgo=",
        name: "Inline",
      }),
    ).toEqual({
      kind: "open-image",
      images: [{ src: "data:image/png;base64,iVBORw0KGgo=", name: "Inline" }],
      index: 0,
    });

    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        method: "hobotnica/notifications/keydown",
        params: {
          key: "u",
          code: "KeyU",
          altKey: true,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
        },
      }),
    ).toEqual({
      kind: "keydown",
      shortcut: {
        key: "u",
        code: "KeyU",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      },
    });

    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        method: "hobotnica/notifications/keydown",
        params: {
          key: "a",
          code: "KeyA",
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
        },
      }),
    ).toBeNull();

    // All Stage 3 cockpit shortcuts must be forwarded from html_render iframes.
    const forwardedStage3Codes = [
      ...["q", "w", "e", "a"].map((key) => ({
        key,
        code: "Key" + key.toUpperCase(),
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      })),
      { key: "1", code: "Digit1", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "2", code: "Digit2", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "3", code: "Digit3", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "4", code: "Digit4", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      {
        key: "]",
        code: "BracketRight",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      },
      { key: "c", code: "KeyC", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "p", code: "KeyP", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "t", code: "KeyT", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "i", code: "KeyI", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "r", code: "KeyR", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "u", code: "KeyU", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      { key: "b", code: "KeyB", altKey: false, ctrlKey: true, metaKey: false, shiftKey: false },
      { key: "b", code: "KeyB", altKey: false, ctrlKey: false, metaKey: true, shiftKey: false },
      { key: "и", code: "KeyB", altKey: false, ctrlKey: true, metaKey: false, shiftKey: false },
      { key: "и", code: "KeyB", altKey: false, ctrlKey: false, metaKey: true, shiftKey: false },
      { key: "k", code: "KeyK", altKey: false, ctrlKey: true, metaKey: false, shiftKey: false },
      { key: "k", code: "KeyK", altKey: false, ctrlKey: false, metaKey: true, shiftKey: false },
    ] as const;

    for (const shortcut of forwardedStage3Codes) {
      expect(isForwardedCockpitShortcut(shortcut)).toBe(true);
      expect(
        parseHtmlRenderBridgeMessage({
          jsonrpc: "2.0",
          method: "hobotnica/notifications/keydown",
          params: shortcut,
        }),
      ).toEqual({ kind: "keydown", shortcut });
    }

    const bootstrapShortcuts = buildCockpitHtmlRenderShortcutsMessage().params.shortcuts;
    expect(bootstrapShortcuts.map((s) => s.key)).toEqual(
      expect.arrayContaining(["1", "2", "3", "4", "]", "c", "p", "t", "u", "i", "r", "b", "k"]),
    );
    expect(bootstrapShortcuts).toEqual(
      expect.arrayContaining([
        { key: "b", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        { key: "b", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
      ]),
    );
  });

  it("reads legacy t3 notifications from already published HTML renders", () => {
    const shortcut = {
      key: "k",
      code: "KeyK",
      altKey: false,
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
    };
    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        method: "t3/notifications/keydown",
        params: shortcut,
      }),
    ).toEqual({ kind: "keydown", shortcut });
    const image = { src: "/api/assets/tok/chart.png", name: "Chart" };
    expect(
      parseHtmlRenderBridgeMessage({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: image,
      }),
    ).toEqual({ kind: "open-image", images: [image], index: 0 });
  });

  it("extracts htmlRender metadata, resolves send/steer/queue intents, and parses slash commands", () => {
    expect(
      extractHtmlRenderMeta({
        htmlRender: { attachmentId: "att-1", title: "Latency", height: 420 },
      }),
    ).toEqual({ attachmentId: "att-1", title: "Latency", height: 420 });

    expect(resolveComposerSendIntent({ activeAction: null, ctrlOrMeta: false })).toBe("send");
    expect(resolveComposerSendIntent({ activeAction: "steer", ctrlOrMeta: false })).toBe("queue");
    expect(resolveComposerSendIntent({ activeAction: "steer", ctrlOrMeta: true })).toBe("steer");

    expect(parseBuiltinSlashCommand("/ultrathink")).toEqual({
      command: "ultrathink",
      remainder: "",
    });
    expect(parseBuiltinSlashCommand("/plan build cockpit")).toEqual({
      command: "plan",
      remainder: "build cockpit",
    });
    expect(parseBuiltinSlashCommand("/custom-provider-cmd")).toBeNull();
  });

  it("parses markdown link targets, derives settings.json path, and cycles Needs You threads", () => {
    expect(parseMarkdownLinkTarget("hobotnica-thread://thread-9")).toEqual({
      kind: "thread",
      threadId: "thread-9",
    });
    expect(parseMarkdownLinkTarget("hobotnica-thread://thread%2D9")).toEqual({
      kind: "thread",
      threadId: "thread-9",
    });
    expect(parseMarkdownLinkTarget("hobotnica-thread://%E0%A4%A")).toEqual({ kind: "ignore" });
    expect(parseMarkdownLinkTarget("hobotnica-thread://bad%ZZid")).toEqual({ kind: "ignore" });
    expect(parseMarkdownLinkTarget("file:///repo/src/App.tsx#L42-L50")).toEqual({
      kind: "editor",
      path: "/repo/src/App.tsx",
      line: 42,
    });
    expect(parseMarkdownLinkTarget("./src/main.tsx:12:4", "/repo")).toEqual({
      kind: "editor",
      path: "/repo/src/main.tsx",
      line: 12,
      column: 4,
    });
    expect(parseMarkdownLinkTarget("https://example.com")).toEqual({
      kind: "external",
      url: "https://example.com",
    });
  });

  it("orders inbox actions globally, deduplicates summaries, and appends legacy and capped overflow", () => {
    const older = "2026-11-27T09:58:00.000Z";
    const newer = "2026-11-27T10:02:00.000Z";
    const approval = {
      kind: "approval" as const,
      id: "shared-id",
      summary: "Approve",
      createdAt: newer,
    };
    const question = {
      kind: "question" as const,
      id: "first-question",
      summary: "Choose",
      createdAt: older,
    };
    const childLineage = {
      parentThreadId: "parent",
      rootThreadId: "root",
      relationshipToParent: "subagent" as const,
    };
    const child = {
      ...makeThread("child", 1, newer),
      lineage: childLineage,
      pendingOperatorActions: [approval, approval],
    };
    const shell: ShellState = {
      ...createInitialShellState(),
      threadsById: {
        root: { ...makeThread("root", 3, newer), pendingOperatorActions: [approval, question] },
        parent: makeThread("parent", 0, newer),
        child,
        legacy: {
          ...makeThread("legacy", 2, newer),
          projectId: "other-project",
          pendingRuntimeRequest: { id: "legacy-id", kind: "command", createdAt: T0 },
        },
        private: {
          ...makeThread("private", 0, newer),
          lineage: childLineage,
          pendingRuntimeRequest: { id: "parent-only", kind: "user_input", createdAt: older },
        },
        archived: {
          ...makeThread("archived", 1, newer),
          archivedAt: newer,
          pendingOperatorActions: [question],
        },
        deleted: {
          ...makeThread("deleted", 1, newer),
          deletedAt: newer,
          pendingOperatorActions: [question],
        },
      },
    };

    const rows = deriveAttentionInbox(shell);
    expect(rows.map(({ thread, action }) => [thread.id, action?.id])).toEqual([
      ["root", "first-question"],
      ["legacy", "legacy-id"],
      ["child", "shared-id"],
      ["root", "shared-id"],
      ["legacy", undefined],
      ["root", undefined],
    ]);
    expect(rows[2]).toMatchObject({
      destination: "root",
      focus: { childKey: "child", requestId: "shared-id" },
    });
    expect(rows.slice(-2).map(({ label }) => label)).toEqual([
      "1 more in this thread",
      "1 more in this thread",
    ]);

    const withThreads = (threadsById: ShellState["threadsById"]) =>
      deriveAttentionInbox({ ...shell, threadsById })[0];
    expect(withThreads({ child, parent: shell.threadsById.parent! })?.destination).toBe("parent");
    expect(withThreads({ child })).toMatchObject({
      destination: "child",
      focus: { childKey: null },
    });
  });

  it("skips disabled providers during default model fallback even when they have cached models", () => {
    const makeProvider = (
      overrides: Partial<WireProviderStatus> & {
        readonly instanceId: string;
        readonly driver: string;
      },
    ): WireProviderStatus => ({
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: T0,
      models: [],
      slashCommands: [],
      skills: [],
      ...overrides,
    });

    const disabledWithCachedModels = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      enabled: false,
      status: "disabled",
      models: [
        {
          slug: "gemini-3.5-pro",
          name: "Gemini 3.5 Pro",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const enabledReady = makeProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      status: "ready",
      models: [
        {
          slug: "gpt-6.1-sol",
          name: "GPT-6.1 Sol",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ],
    });

    // Disabled provider never wins fallback when an enabled provider is available.
    expect(pickDefaultModelSelection([disabledWithCachedModels, enabledReady], null)).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
    });

    // Disabled provider with cached models NEVER wins even when it is the only provider with models.
    expect(pickDefaultModelSelection([disabledWithCachedModels], null)).toBeNull();

    // Settings default pointing to an explicitly disabled provider falls back to an enabled provider.
    const disabledDefaultSettings = {
      defaultModelSelection: { instanceId: "antigravity", model: "gemini-3.5-pro" },
    } as unknown as WireServerSettings;
    expect(
      pickDefaultModelSelection([disabledWithCachedModels, enabledReady], disabledDefaultSettings),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
    });
    expect(
      pickDefaultModelSelection([disabledWithCachedModels], disabledDefaultSettings),
    ).toBeNull();

    // Project defaultModelSelection pointing to a disabled provider falls back to an enabled provider (Astra M2).
    const disabledProjectDefault = { instanceId: "antigravity", model: "gemini-3.5-pro" };
    const enabledProjectDefault = { instanceId: "codex", model: "gpt-6.1-sol" };
    expect(
      pickDefaultModelSelection(
        [disabledWithCachedModels, enabledReady],
        null,
        disabledProjectDefault,
      ),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.1-sol",
    });
    expect(
      pickDefaultModelSelection([disabledWithCachedModels], null, disabledProjectDefault),
    ).toBeNull();
    expect(
      pickDefaultModelSelection(
        [disabledWithCachedModels, enabledReady],
        disabledDefaultSettings,
        enabledProjectDefault,
      ),
    ).toEqual(enabledProjectDefault);
  });

  it("resolves effective default runtimeMode from project override -> server settings -> auto (never full-access by default)", () => {
    expect(resolveEffectiveDefaultRuntimeMode({})).toBe("auto");
    expect(
      resolveEffectiveDefaultRuntimeMode({
        projectDefaultRuntimeMode: null,
        settingsDefaultRuntimeMode: null,
      }),
    ).toBe("auto");
    expect(
      resolveEffectiveDefaultRuntimeMode({ settingsDefaultRuntimeMode: "approval-required" }),
    ).toBe("approval-required");
    expect(resolveEffectiveDefaultRuntimeMode({ settingsDefaultRuntimeMode: "auto" })).toBe("auto");
    expect(resolveEffectiveDefaultRuntimeMode({ settingsDefaultRuntimeMode: "full-access" })).toBe(
      "full-access",
    );
    expect(
      resolveEffectiveDefaultRuntimeMode({
        projectDefaultRuntimeMode: "approval-required",
        settingsDefaultRuntimeMode: "full-access",
      }),
    ).toBe("approval-required");
  });

  it("persists CockpitUiPrefs under hobotnica.cockpit.v1.prefs and degrades safely on storage failure", () => {
    const map = new Map<string, string>();
    const storage: StorageLike = {
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: (key) => {
        map.delete(key);
      },
    };

    expect(PERSISTENCE_KEYS.prefs).toBe("hobotnica.cockpit.v1.prefs");
    expect(readCockpitUiPrefs(storage)).toEqual({ showRawDelegationTools: false });
    expect(writeCockpitUiPrefs({ showRawDelegationTools: true }, storage)).toBe(true);
    expect(readCockpitUiPrefs(storage)).toEqual({ showRawDelegationTools: true });

    map.set(PERSISTENCE_KEYS.prefs, "{invalid-json");
    expect(readCockpitUiPrefs(storage)).toEqual({ showRawDelegationTools: false });

    const throwingStorage: StorageLike = {
      length: 1,
      key: () => {
        throw new Error("SecurityError");
      },
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(readCockpitUiPrefs(throwingStorage)).toEqual({ showRawDelegationTools: false });
    expect(writeCockpitUiPrefs({ showRawDelegationTools: true }, throwingStorage)).toBe(false);
    expect(readCockpitUiPrefs(null)).toEqual({ showRawDelegationTools: false });

    // PersistedUiPrefs defaults showClaudeVillePortraits to true when omitted, and persists explicit false.
    map.clear();
    expect(readPersistedUiPrefs(storage).showClaudeVillePortraits).toBe(true);
    expect(
      writeCockpitUiPrefs(
        { ...readPersistedUiPrefs(storage), showClaudeVillePortraits: false },
        storage,
      ),
    ).toBe(true);
    expect(readPersistedUiPrefs(storage).showClaudeVillePortraits).toBe(false);
  });

  it("handleModalFocusTrap excludes hidden, display:none, aria-hidden ancestors, and zero-rect elements when layout boxes exist", () => {
    const dialog = document.createElement("div");
    dialog.tabIndex = -1;
    const firstVisible = document.createElement("button");
    firstVisible.textContent = "First";
    const hiddenAttrBtn = document.createElement("button");
    hiddenAttrBtn.hidden = true;
    const ariaHiddenWrap = document.createElement("div");
    ariaHiddenWrap.setAttribute("aria-hidden", "true");
    const ariaHiddenChild = document.createElement("button");
    ariaHiddenWrap.appendChild(ariaHiddenChild);
    const displayNoneBtn = document.createElement("button");
    displayNoneBtn.style.display = "none";
    const zeroRectBtn = document.createElement("button");
    const lastVisible = document.createElement("button");
    lastVisible.textContent = "Last";

    dialog.append(
      firstVisible,
      hiddenAttrBtn,
      ariaHiddenWrap,
      displayNoneBtn,
      zeroRectBtn,
      lastVisible,
    );
    document.body.appendChild(dialog);

    const fakeRect = {
      x: 0,
      y: 0,
      width: 40,
      height: 20,
      top: 0,
      left: 0,
      bottom: 20,
      right: 40,
      toJSON: () => ({}),
    } as DOMRect;
    dialog.getClientRects = () => [fakeRect] as unknown as DOMRectList;
    firstVisible.getClientRects = () => [fakeRect] as unknown as DOMRectList;
    lastVisible.getClientRects = () => [fakeRect] as unknown as DOMRectList;
    zeroRectBtn.getClientRects = () => [] as unknown as DOMRectList;

    lastVisible.focus();
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    handleModalFocusTrap(tabEvent, dialog);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstVisible);

    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      cancelable: true,
    });
    handleModalFocusTrap(shiftTabEvent, dialog);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lastVisible);

    // An aria-hidden="true" ancestor ABOVE container must NOT hide focusable controls inside container.
    const outerWrapper = document.createElement("div");
    outerWrapper.setAttribute("aria-hidden", "true");
    document.body.appendChild(outerWrapper);
    outerWrapper.appendChild(dialog);
    lastVisible.focus();
    const tabUnderAriaHiddenParent = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    handleModalFocusTrap(tabUnderAriaHiddenParent, dialog);
    expect(tabUnderAriaHiddenParent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstVisible);

    outerWrapper.remove();
  });

  it.each(["tokens.css", "theme-obsidian.css"])(
    "guarantees WCAG AA (>= 4.5:1) relative luminance contrast for --ink-muted against all dark surface tokens in %s",
    (fileName) => {
      const tokensPath = NodePath.resolve(import.meta.dirname, "../styles", fileName);
      const tokensCss = NodeFS.readFileSync(tokensPath, "utf8");

      const readHexToken = (name: string): string => {
        const match = new RegExp(`${name}\\s*:\\s*(#[0-9a-f]{6})\\s*;`, "i").exec(tokensCss);
        expect(match?.[1], `Expected CSS token ${name} in ${fileName}`).toBeDefined();
        return match![1]!;
      };

      const relativeLuminance = (hex: string): number => {
        const n = Number.parseInt(hex.slice(1), 16);
        const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
          const s = c / 255;
          return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
      };

      const contrastRatio = (fgHex: string, bgHex: string): number => {
        const l1 = relativeLuminance(fgHex);
        const l2 = relativeLuminance(bgHex);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const inkMuted = readHexToken("--ink-muted");
      const inkSecondary = readHexToken("--ink-secondary");
      const inkPrimary = readHexToken("--ink-primary");

      const surfaces = [
        "--surface-rail",
        "--surface-canvas",
        "--surface-panel",
        "--surface-popover",
        "--surface-elevated",
      ] as const;

      for (const surfaceToken of surfaces) {
        const surfaceHex = readHexToken(surfaceToken);
        expect(
          contrastRatio(inkMuted, surfaceHex),
          `--ink-muted (${inkMuted}) vs ${surfaceToken} (${surfaceHex})`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(inkSecondary, surfaceHex),
          `--ink-secondary (${inkSecondary}) vs ${surfaceToken} (${surfaceHex})`,
        ).toBeGreaterThanOrEqual(6.5);
        expect(
          contrastRatio(inkPrimary, surfaceHex),
          `--ink-primary (${inkPrimary}) vs ${surfaceToken} (${surfaceHex})`,
        ).toBeGreaterThanOrEqual(12);
      }
    },
  );
});

describe("matchesLetterShortcut physical-code fallback", () => {
  const optionM = {
    key: "µ",
    code: "KeyM",
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
  };
  const cyrillicM = { ...optionM, key: "ь" };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const loadWithPlatform = async (platform: string) => {
    vi.resetModules();
    vi.stubGlobal("navigator", { platform, userAgent: platform });
    return import("./cockpitHelpers.ts");
  };

  it("falls back to event.code for non-Latin glyphs off macOS", async () => {
    const helpers = await loadWithPlatform("Linux x86_64");
    expect(helpers.IS_MAC).toBe(false);
    expect(helpers.matchesLetterShortcut(cyrillicM, "m", "KeyM")).toBe(true);
    expect(helpers.matchesLetterShortcut(optionM, "m", "KeyM")).toBe(true);
    expect(helpers.matchesLetterShortcut({ ...optionM, key: "," }, "m", "KeyM")).toBe(false);
  });

  it("never hijacks macOS Option-composed accents through the physical code", async () => {
    const helpers = await loadWithPlatform("MacIntel");
    expect(helpers.IS_MAC).toBe(true);
    expect(helpers.matchesLetterShortcut(optionM, "m", "KeyM")).toBe(false);
    expect(helpers.matchesLetterShortcut(cyrillicM, "m", "KeyM")).toBe(false);
    expect(helpers.matchesLetterShortcut({ ...optionM, key: "M" }, "m", "KeyM")).toBe(true);
  });

  it("keeps Cmd/Ctrl chords on macOS non-Latin layouts working through the physical code", async () => {
    const helpers = await loadWithPlatform("MacIntel");
    const cyrillicK = { key: "л", code: "KeyK", shiftKey: false };
    expect(
      helpers.matchesLetterShortcut(
        { ...cyrillicK, altKey: false, ctrlKey: false, metaKey: true },
        "k",
        "KeyK",
      ),
    ).toBe(true);
    expect(
      helpers.matchesLetterShortcut(
        { ...cyrillicK, altKey: false, ctrlKey: true, metaKey: false },
        "k",
        "KeyK",
      ),
    ).toBe(true);
    expect(
      helpers.matchesLetterShortcut(
        { ...cyrillicK, key: "˚", altKey: true, ctrlKey: false, metaKey: false },
        "k",
        "KeyK",
      ),
    ).toBe(false);
  });
});

describe("hasBlockingModal and IME/editable key guards", () => {
  it("reports blocking modals consistently including saveRosterTarget", () => {
    const clear = {
      settingsModalOpen: false,
      addProjectModalOpen: false,
      commandPaletteOpen: false,
      saveRosterTarget: null,
    };
    expect(hasBlockingModal(clear)).toBe(false);
    expect(hasBlockingModal({ ...clear, settingsModalOpen: true })).toBe(true);
    expect(hasBlockingModal({ ...clear, addProjectModalOpen: true })).toBe(true);
    expect(hasBlockingModal({ ...clear, commandPaletteOpen: true })).toBe(true);
    expect(hasBlockingModal({ ...clear, saveRosterTarget: { id: "r1" } })).toBe(true);
  });

  it("detects IME composition, dead keys, keyCode 229, and editable controls", () => {
    expect(isImeKeyEvent({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeKeyEvent({ key: "Enter", isComposing: true })).toBe(true);
    expect(isImeKeyEvent({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeKeyEvent({ key: "Process" })).toBe(true);
    expect(isImeKeyEvent({ key: "Dead" })).toBe(true);
    expect(isImeKeyEvent({ key: "Enter", keyCode: 229 })).toBe(true);
    expect(isImeKeyEvent({ key: "Enter", nativeEvent: { keyCode: 229 } })).toBe(true);

    const input = document.createElement("input");
    const button = document.createElement("button");
    const combobox = document.createElement("div");
    combobox.setAttribute("role", "combobox");
    const innerSpan = document.createElement("span");
    combobox.appendChild(innerSpan);
    document.body.append(input, button, combobox);
    try {
      expect(isImeOrEditableKeyEvent({ key: "j", target: button })).toBe(false);
      expect(isImeOrEditableKeyEvent({ key: "j", target: input })).toBe(true);
      expect(isImeOrEditableKeyEvent({ key: "j", target: innerSpan })).toBe(true);
      input.focus();
      expect(isImeOrEditableKeyEvent({ key: "j", target: button })).toBe(true);
    } finally {
      input.remove();
      button.remove();
      combobox.remove();
    }
  });
});
