import type { WireProviderAuthState } from "@hobotnica/contracts/cockpitWireTypes";
import { StrictMode, act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetClaudeVillePortraitCacheForTest } from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { AntigravityAuthControls } from "./ProviderInstanceConfigForm.tsx";
import {
  clearProviderSettingsTarget,
  requestGridSettings,
  requestProviderSettings,
} from "./providerSettingsTarget.ts";
import { SettingsModal } from "./SettingsModal.tsx";
import {
  T0,
  findButtonByText,
  makeServerConfigState,
  makeSettings,
  makeSettingsProvider,
  setInputValue,
} from "../testUtils/settingsTestHelpers.ts";

describe("SettingsModal providers", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  it("renders Antigravity 3-part status, agy CLI import, Google OAuth code-paste, Cancel, Sign out, and never renders agy auth login", async () => {
    const antigravity = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      installed: true,
      version: "0.9.4",
      status: "warning",
      auth: { status: "unauthenticated", label: "Not signed in" },
      models: [],
    });
    const providers = [antigravity];
    const settings = makeSettings();

    const startProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "starting",
      flowId: "flow-agy-1",
      authorizationUrl: null,
      expiresAt: null,
      message: "Starting sign-in",
    } satisfies WireProviderAuthState);
    const respondProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "verifying",
      flowId: "flow-agy-1",
      authorizationUrl: null,
      expiresAt: null,
      message: "Verifying sign-in",
    } satisfies WireProviderAuthState);
    const cancelProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "cancelled",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: "Cancelled",
    } satisfies WireProviderAuthState);
    const logoutProviderAuth = vi.fn().mockResolvedValue({
      instanceId: "antigravity",
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: "Signed out",
    } satisfies WireProviderAuthState);
    const openExternal = vi.fn().mockResolvedValue(undefined);

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      providerAuthByInstanceId: {
        antigravity: {
          instanceId: "antigravity",
          phase: "idle",
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          message: null,
          methods: [
            { id: "oauth-personal", name: "Sign in with Google", description: null, type: "agent" },
            {
              id: "agy-cli-import",
              name: "Use agy CLI sign-in",
              description: "Import local CLI sign-in",
              type: "agent",
              accountEmail: "dev@example.com",
            },
          ],
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      startProviderAuth,
      respondProviderAuth,
      cancelProviderAuth,
      logoutProviderAuth,
      openExternal,
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="gemini"]')!;
    expect(card).not.toBeNull();
    // 3-part status labels and values
    expect(card.textContent).toContain("Binary");
    expect(card.textContent).toContain("Installed");
    expect(card.textContent).toContain("Account");
    expect(card.textContent).toContain("Unauthenticated");
    expect(card.textContent).toContain("Models");
    expect(card.textContent).toContain("0 models");
    // NEVER renders bogus agy auth login command
    expect(container.textContent).not.toContain("agy auth login");

    // 1-click agy CLI import button shows accountEmail and calls startProviderAuth
    const importBtn = findButtonByText(card, "Use agy CLI sign-in")!;
    expect(importBtn).not.toBeNull();
    expect(importBtn.textContent).toContain("dev@example.com");

    await act(async () => {
      importBtn.click();
    });
    expect(startProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      methodId: "agy-cli-import",
    });

    // Google sign-in button triggers oauth-personal
    const googleBtn = findButtonByText(card, "Sign in with Google")!;
    await act(async () => {
      googleBtn.click();
    });
    expect(startProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      methodId: "oauth-personal",
    });

    // Transition to waiting state with code-paste interaction
    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "waiting",
            flowId: "flow-google-42",
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
            expiresAt: T0,
            message: "Open the Google sign-in link, then paste the code.",
            interaction: {
              type: "credentials",
              id: "flow-google-42",
              fields: [{ name: "code", label: "Code from the Antigravity page", secret: false }],
            },
          },
        },
      });
    });

    const openLinkBtn = findButtonByText(card, "Open Google sign-in")!;
    expect(openLinkBtn).not.toBeNull();
    await act(async () => {
      openLinkBtn.click();
    });
    expect(openExternal).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
    );

    const codeInput = card.querySelector<HTMLInputElement>(
      'input[aria-label="Antigravity authorization code"]',
    )!;
    act(() => {
      setInputValue(codeInput, "4/0A-sample-code");
    });

    const submitBtn = findButtonByText(card, "Submit code")!;
    await act(async () => {
      submitBtn.click();
    });
    expect(respondProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      flowId: "flow-google-42",
      interactionId: "flow-google-42",
      response: {
        type: "credentials",
        values: { code: "4/0A-sample-code" },
      },
    });

    // Cancel during waiting
    const cancelBtn = findButtonByText(card, "Cancel")!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(cancelProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      flowId: "flow-google-42",
    });

    // Authenticated state shows Sign out (and zero-models catalog warning when 0 models)
    act(() => {
      useCockpitStore.setState({
        providers: [
          makeSettingsProvider({
            instanceId: "antigravity",
            driver: "antigravity",
            displayName: "Antigravity",
            status: "warning",
            auth: { status: "authenticated", email: "dev@example.com" },
            models: [],
          }),
        ],
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "succeeded",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: "Signed in.",
          },
        },
      });
    });

    expect(card.textContent).toContain("Catalog empty");
    const signOutBtn = findButtonByText(card, "Sign out")!;
    expect(signOutBtn).not.toBeNull();
    await act(async () => {
      signOutBtn.click();
    });
    expect(logoutProviderAuth).toHaveBeenCalledWith("antigravity");
  });

  it("turns a missing provider CLI into calm install/PATH guidance and keeps installed, auth-needed, custom-path, and real error states intact", () => {
    const codex = makeSettingsProvider({ version: null });
    const claude = makeSettingsProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Claude Agent CLI (`claude`) was not found on PATH.",
      models: [],
    });
    const antigravity = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      status: "warning",
      auth: { status: "unauthenticated" },
      message: "Sign in to Antigravity to load models.",
      models: [],
    });
    const glm = makeSettingsProvider({
      instanceId: "glm-acp",
      driver: "acpRegistry",
      displayName: "GLM",
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Local ACP executable is not available on this environment's PATH.",
      models: [],
    });
    const broken = makeSettingsProvider({
      instanceId: "custom-acp",
      driver: "acpRegistry",
      displayName: "Custom ACP",
      status: "error",
      message: "ACP handshake failed.",
    });
    const providers = [codex, claude, antigravity, glm, broken];
    const baseSettings = makeSettings();
    const settings = makeSettings({
      providerInstances: {
        ...baseSettings.providerInstances,
        codex: { driver: "codex", enabled: true, config: { binaryPath: "/opt/codex/bin/codex" } },
      },
    });

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = (key: string) => container.querySelector(`[data-provider-card="${key}"]`)!;
    const chip = (key: string) => card(key).querySelector<HTMLElement>("[data-provider-status]")!;
    const diagnostic = (key: string) =>
      card(key).querySelector<HTMLParagraphElement>("[data-provider-diagnostic]");

    expect(container.textContent).not.toContain("Missing");

    const claudeCard = card("claude");
    expect(chip("claude").textContent).toBe("Not installed");
    expect(chip("claude").dataset.tone).toBe("warn");
    expect(claudeCard.getAttribute("data-tone")).toBe("warn");
    expect(claudeCard.textContent).toContain("Not found");
    expect(claudeCard.textContent).not.toContain("claude /login");
    const claudeHint = diagnostic("claude")!;
    expect(claudeHint.dataset.tone).toBe("info");
    expect(claudeHint.dataset.strong).toBeUndefined();
    expect(claudeHint.textContent).toBe(
      "Claude Agent CLI (`claude`) was not found on PATH. Install claude or add it to PATH, then refresh.",
    );
    expect(claudeHint.querySelector("code")?.textContent).toBe("claude");
    expect(claudeHint.querySelector("[data-provider-install-hint]")).not.toBeNull();

    const glmHint = diagnostic("glm")!;
    expect(chip("glm").textContent).toBe("Not installed");
    expect(glmHint.textContent).toContain(
      "Check that /opt/bin/glm-acp-agent exists and is executable, then Save & Test.",
    );

    const codexCard = card("codex");
    expect(chip("codex").textContent).toBe("Ready");
    expect(codexCard.textContent).toContain("Installed");
    expect(codexCard.textContent).toContain("/opt/codex/bin/codex");
    expect(diagnostic("codex")).toBeNull();

    const antigravityCard = card("gemini");
    expect(chip("gemini").textContent).toBe("Warning");
    expect(antigravityCard.textContent).toContain("Installed");
    expect(antigravityCard.textContent).toContain("Unauthenticated");
    expect(diagnostic("gemini")!.textContent).toBe("Sign in to Antigravity to load models.");

    expect(chip("custom-acp").textContent).toBe("Error");
    const brokenDiagnostic = diagnostic("custom-acp")!;
    expect(brokenDiagnostic.dataset.tone).toBe("fail");
    expect(brokenDiagnostic.textContent).toBe("ACP handshake failed.");
  });

  it("keeps unrelated not-installed errors red without CLI advice and treats Windows custom paths as paths", () => {
    const codex = makeSettingsProvider({
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message:
        "Could not start Codex CLI (`C:\\Tools\\codex.exe`). Make sure the configured executable exists and can be run.",
      models: [],
    });
    const unknownAgent = makeSettingsProvider({
      instanceId: "registry-unknown",
      driver: "acpRegistry",
      displayName: "Unknown Agent",
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "ACP Registry does not contain agent 'ghost-agent'.",
      models: [],
    });
    const unsupportedPlatform = makeSettingsProvider({
      instanceId: "registry-unsupported",
      driver: "acpRegistry",
      displayName: "Unsupported Agent",
      installed: false,
      version: "1.0.0",
      status: "error",
      auth: { status: "unknown" },
      message: "ACP Registry agent 'arm-only' has no compatible distribution for this environment.",
      models: [],
    });
    const providers = [codex, unknownAgent, unsupportedPlatform];
    const baseSettings = makeSettings();
    const settings = makeSettings({
      providerInstances: {
        ...baseSettings.providerInstances,
        codex: { driver: "codex", enabled: true, config: { binaryPath: "C:\\Tools\\codex.exe" } },
      },
    });

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = (key: string) => container.querySelector(`[data-provider-card="${key}"]`)!;
    const chip = (key: string) => card(key).querySelector<HTMLElement>("[data-provider-status]")!;
    const diagnostic = (key: string) =>
      card(key).querySelector<HTMLParagraphElement>("[data-provider-diagnostic]")!;

    expect(chip("codex").textContent).toBe("Not installed");
    expect(chip("codex").dataset.tone).toBe("warn");
    expect(diagnostic("codex").textContent).toContain(
      "can be run. Check that C:\\Tools\\codex.exe exists and is executable, then refresh.",
    );
    expect(diagnostic("codex").textContent).not.toContain("add it to PATH");

    for (const [key, message] of [
      ["registry-unknown", "ACP Registry does not contain agent 'ghost-agent'."],
      [
        "registry-unsupported",
        "ACP Registry agent 'arm-only' has no compatible distribution for this environment.",
      ],
    ] as const) {
      expect(chip(key).textContent).toBe("Error");
      expect(chip(key).dataset.tone).toBe("fail");
      expect(diagnostic(key).dataset.tone).toBe("fail");
      expect(diagnostic(key).textContent).toBe(message);
      expect(card(key).textContent).not.toContain("Not installed");
      expect(card(key).textContent).not.toContain("PATH");
    }
  });

  it("handles Antigravity starting/verifying/failed states, openExternal fallback, Codex/Claude login chips, and custom providers", async () => {
    const codex = makeSettingsProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      auth: { status: "unauthenticated" },
      status: "warning",
    });
    const claude = makeSettingsProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      auth: { status: "unauthenticated" },
      status: "warning",
    });
    const antigravity = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      auth: { status: "unauthenticated" },
      status: "warning",
      models: [],
    });
    const custom = makeSettingsProvider({
      instanceId: "custom-acp",
      driver: "acpRegistry",
      displayName: "Custom ACP",
      status: "ready",
    });
    const providers = [codex, claude, antigravity, custom];
    const settings = makeSettings();
    const openExternal = vi.fn().mockRejectedValue(new Error("RPC openExternal unavailable"));
    const windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const refreshProviders = vi.fn().mockResolvedValue(providers);

    useCockpitStore.setState({
      providers,
      settings,
      serverConfig: makeServerConfigState(settings, providers),
      providerAuthByInstanceId: {
        antigravity: {
          instanceId: "antigravity",
          phase: "starting",
          flowId: "flow-1",
          authorizationUrl: null,
          expiresAt: null,
          message: "Starting Google sign-in.",
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      openExternal,
      refreshProviders,
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    expect(container.querySelector("[data-provider-readiness]")?.textContent).toBe("1/7 ready");
    expect(container.textContent).toContain("codex login");
    expect(container.textContent).toContain("claude /login");
    expect(container.textContent).toContain("Additional providers");
    expect(container.textContent).toContain("Custom ACP");
    expect(container.textContent).toContain("Connecting to Antigravity...");

    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "verifying",
            flowId: "flow-1",
            authorizationUrl: null,
            expiresAt: null,
            message: "Checking access",
          },
        },
      });
    });
    expect(container.textContent).toContain("Verifying sign-in & loading models...");

    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "waiting",
            flowId: "flow-1",
            authorizationUrl: "https://accounts.google.com/o/oauth2/fallback",
            expiresAt: null,
            message: null,
          },
        },
      });
    });
    const openLinkBtn = findButtonByText(container, "Open Google sign-in")!;
    await act(async () => {
      openLinkBtn.click();
    });
    expect(openExternal).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/fallback");
    expect(windowOpenSpy).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/fallback",
      "_blank",
      "noopener,noreferrer",
    );

    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "failed",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: "OAuth code rejected.",
          },
        },
      });
    });
    expect(container.textContent).toContain("OAuth code rejected.");

    const refreshAllBtn = findButtonByText(container, "Refresh All")!;
    await act(async () => {
      refreshAllBtn.click();
    });
    expect(refreshProviders).toHaveBeenCalledWith({ fresh: true, refreshModels: true });
  });

  it("opens remote Google sign-in once via window.open without calling openExternal, rejects non-https URLs, hardens code input, and hides agy CLI import when authenticated", async () => {
    const antigravityUnauth = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [],
    });
    const settings = makeSettings();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const startProviderAuth = vi.fn().mockResolvedValue(undefined);
    const windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);

    useCockpitStore.setState({
      providers: [antigravityUnauth],
      settings,
      serverConfig: makeServerConfigState(settings, [antigravityUnauth]),
      providerAuthByInstanceId: {
        antigravity: {
          instanceId: "antigravity",
          phase: "waiting",
          flowId: "flow-remote-1",
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=remote",
          expiresAt: T0,
          message: "Open Google sign-in.",
          interaction: {
            type: "credentials",
            id: "flow-remote-1",
            fields: [{ name: "code", label: "Authorization code", secret: false }],
          },
        },
      },
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
      startProviderAuth,
      openExternal,
    });

    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="gemini"]')!;
    const codeInput = card.querySelector<HTMLInputElement>(
      'input[aria-label="Antigravity authorization code"]',
    )!;
    expect(codeInput.getAttribute("autocomplete")).toBe("off");
    expect(codeInput.getAttribute("spellcheck")).toBe("false");

    // Remote client hostname: window.open(..., "noopener,noreferrer") returns null per spec;
    // must be called ONCE and NEVER fall through to server-host openExternal.
    const originalLocation = window.location;
    vi.stubGlobal("location", {
      ...originalLocation,
      hostname: "cockpit.example.com",
    });
    try {
      const openLinkBtn = findButtonByText(card, "Open Google sign-in")!;
      await act(async () => {
        openLinkBtn.click();
      });
      expect(windowOpenSpy).toHaveBeenCalledTimes(1);
      expect(windowOpenSpy).toHaveBeenCalledWith(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=remote",
        "_blank",
        "noopener,noreferrer",
      );
      expect(openExternal).not.toHaveBeenCalled();

      // Reject non-https URLs cleanly without calling window.open or openExternal.
      windowOpenSpy.mockClear();
      act(() => {
        useCockpitStore.setState({
          providerAuthByInstanceId: {
            antigravity: {
              instanceId: "antigravity",
              phase: "waiting",
              flowId: "flow-remote-1",
              authorizationUrl: "javascript:alert(1)",
              expiresAt: T0,
              message: "Open Google sign-in.",
            },
          },
        });
      });

      const badLinkBtn = findButtonByText(card, "Open Google sign-in")!;
      await act(async () => {
        badLinkBtn.click();
      });
      expect(windowOpenSpy).not.toHaveBeenCalled();
      expect(openExternal).not.toHaveBeenCalled();
      expect(card.textContent).toContain("only https:// URLs are allowed");
    } finally {
      vi.unstubAllGlobals();
    }

    // Authenticated state hides "Use agy CLI sign-in" even when agy-cli-import method is advertised.
    act(() => {
      useCockpitStore.setState({
        providers: [
          makeSettingsProvider({
            instanceId: "antigravity",
            driver: "antigravity",
            displayName: "Antigravity",
            status: "ready",
            auth: { status: "authenticated", email: "dev@example.com" },
          }),
        ],
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "idle",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: null,
            methods: [
              {
                id: "agy-cli-import",
                name: "Use agy CLI sign-in",
                description: null,
                type: "agent",
                accountEmail: "dev@example.com",
              },
            ],
          },
        },
      });
    });
    expect(findButtonByText(card, "Use agy CLI sign-in")).toBeNull();
    expect(findButtonByText(card, "Switch to agy CLI sign-in")).toBeNull();

    // Authenticated on a DIFFERENT account shows 1-click "Switch to agy CLI sign-in (other@example.com)".
    startProviderAuth.mockClear();
    act(() => {
      useCockpitStore.setState({
        providerAuthByInstanceId: {
          antigravity: {
            instanceId: "antigravity",
            phase: "idle",
            flowId: null,
            authorizationUrl: null,
            expiresAt: null,
            message: null,
            methods: [
              {
                id: "agy-cli-import",
                name: "Use agy CLI sign-in",
                description: null,
                type: "agent",
                accountEmail: "other@example.com",
              },
            ],
          },
        },
      });
    });

    const switchBtn = findButtonByText(card, "Switch to agy CLI sign-in");
    expect(switchBtn).not.toBeNull();
    expect(switchBtn?.textContent).toContain("(other@example.com)");
    await act(async () => {
      switchBtn!.click();
    });
    expect(startProviderAuth).toHaveBeenCalledWith({
      instanceId: "antigravity",
      methodId: "agy-cli-import",
    });
  });

  it.each([
    ["codex", "codex"],
    ["claude", "claudeAgent"],
    ["gemini", "antigravity"],
    ["grok", "grok"],
  ])("protects the built-in %s ID and creates it only when absent", async (cardKey, instanceId) => {
    const updateSettings = vi.fn().mockResolvedValue({});
    const foreign = {
      driver: "acpRegistry",
      config: { commandPath: "other" },
      environment: [{ name: "HOME", value: "custom" }],
    };
    const snapshot = makeSettings({ providerInstances: { [instanceId]: foreign } });
    useCockpitStore.setState({
      settings: null,
      providers: [],
      updateSettings,
      refreshProviders: vi.fn().mockResolvedValue([]),
    });
    act(() =>
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    const card = container.querySelector(`[data-provider-card="${cardKey}"]`)!;
    const enable = () => findButtonByText(card, "Enable")!;
    expect(enable().disabled).toBe(true);
    act(() =>
      useCockpitStore.setState({
        settings: snapshot,
        providers: [makeSettingsProvider({ driver: "acpRegistry", instanceId })],
      }),
    );
    expect(enable().disabled).toBe(true);
    expect(card.textContent).toContain("acpRegistry");
    act(() => enable().click());
    expect(updateSettings).not.toHaveBeenCalled();
    act(() => useCockpitStore.setState({ settings: makeSettings(), providers: [] }));
    await act(async () => enable().click());
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "create",
        instanceId,
        instance: expect.objectContaining({ driver: instanceId, enabled: true }),
      },
    });
  });

  it("enables a project-only provider globally without replacing its configuration", async () => {
    const instance = { driver: "codex", enabled: false, config: { binaryPath: "/opt/codex" } };
    const settings = makeSettings({
      providerInstances: { codex: instance },
      projectSettingsOverrides: { project: { providerInstances: { codex: { enabled: true } } } },
    });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    useCockpitStore.setState({
      settings,
      providers: [makeSettingsProvider({ instanceId: "codex", driver: "codex", enabled: true })],
      updateSettings,
      refreshProviders: vi.fn().mockResolvedValue([]),
    });
    act(() =>
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />),
    );
    const card = container.querySelector('[data-provider-card="codex"]')!;
    expect(card.textContent).toContain("Enabled by project");
    await act(async () => findButtonByText(card, "Enable")!.click());
    expect(updateSettings).toHaveBeenCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "codex",
        instanceId: "codex",
        instance: { ...instance, enabled: true },
      },
    });
  });

  it("enables and disables the Grok instance", async () => {
    const settings = makeSettings();
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([]);
    useCockpitStore.setState({ settings, providers: [], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="grok"]')!;
    expect(card.textContent).toContain("grok login");
    await act(async () => {
      findButtonByText(card, "Enable")!.click();
    });
    const instance = { driver: "grok", displayName: "Grok", enabled: true };
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: { operation: "create", instanceId: "grok", instance },
    });

    act(() => {
      useCockpitStore.setState({
        settings: {
          ...settings,
          providerInstances: { ...settings.providerInstances, grok: instance },
        },
        providers: [makeSettingsProvider({ instanceId: "grok", ...instance })],
      });
    });
    await act(async () => {
      findButtonByText(card, "Disable")!.click();
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "grok",
        instanceId: "grok",
        instance: { ...instance, enabled: false },
      },
    });
    expect(refreshProviders).toHaveBeenLastCalledWith({
      instanceId: "grok",
      fresh: true,
      refreshModels: true,
    });
  });

  it("saves and clears the Grok binary override while preserving existing instance settings", async () => {
    const instance = {
      driver: "grok",
      displayName: "Grok Work",
      enabled: false,
      accentColor: "#8899aa",
      environment: [{ name: "GROK_HOME", value: "/opt/grok" }],
    };
    const config = { customModels: [{ slug: "grok-test" }] };
    const provider = makeSettingsProvider({ instanceId: "grok-work", ...instance });
    const settings = makeSettings({ providerInstances: { "grok-work": { ...instance, config } } });
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue([provider]);
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="grok"]')!;
    const input = card.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    const save = findButtonByText(card, /^Save$/)!;
    expect(input.value).toBe("");
    expect(save.disabled).toBe(true);
    const binaryPath = "/opt/tools/Grok Build/grok";
    const withOverride = { ...instance, config: { ...config, binaryPath } };
    act(() => setInputValue(input, ` ${binaryPath} `));
    await act(async () => save.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "grok",
        instanceId: "grok-work",
        instance: withOverride,
      },
    });
    expect(refreshProviders).toHaveBeenCalledExactlyOnceWith({
      instanceId: "grok-work",
      fresh: true,
      refreshModels: true,
    });
    expect(updateSettings).toHaveBeenCalledBefore(refreshProviders);

    act(() => {
      useCockpitStore.setState({
        settings: { ...settings, providerInstances: { "grok-work": withOverride } },
      });
    });
    expect(input.value).toBe(binaryPath);
    act(() => setInputValue(input, "  "));
    await act(async () => save.click());
    expect(updateSettings).toHaveBeenLastCalledWith({
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        expectedDriver: "grok",
        instanceId: "grok-work",
        instance: { ...instance, config },
      },
    });
    expect(refreshProviders).toHaveBeenCalledTimes(2);
    expect(refreshProviders).toHaveBeenLastCalledWith({
      instanceId: "grok-work",
      fresh: true,
      refreshModels: true,
    });
  });

  it("keeps the Grok draft when a stale upsert encounters a different driver", async () => {
    const provider = makeSettingsProvider({ instanceId: "work", driver: "grok" });
    const settings = makeSettings({ providerInstances: { work: { driver: "grok" } } });
    const updateSettings = vi.fn().mockRejectedValue(new Error("Provider driver changed"));
    const refreshProviders = vi.fn();
    useCockpitStore.setState({ settings, providers: [provider], updateSettings, refreshProviders });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });
    const card = container.querySelector('[data-provider-card="grok"]')!;
    const input = card.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    act(() => setInputValue(input, "/opt/grok"));
    await act(async () => findButtonByText(card, /^Save$/)!.click());
    expect(updateSettings.mock.calls[0]?.[0].providerInstanceMutation).toMatchObject({
      operation: "upsert",
      instanceId: "work",
      expectedDriver: "grok",
    });
    expect(refreshProviders).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Provider driver changed");
    expect(input.value).toBe("/opt/grok");
  });

  it("shows binary path settings and missing CLI guidance for an additional Grok instance", () => {
    const grok = makeSettingsProvider({ instanceId: "grok", driver: "grok", displayName: "Grok" });
    const additionalGrok = makeSettingsProvider({
      instanceId: "work",
      driver: "grok",
      displayName: "Work",
      installed: false,
      status: "error",
      message: "Grok CLI not found",
    });
    useCockpitStore.setState({ settings: makeSettings(), providers: [grok, additionalGrok] });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const card = container.querySelector('[data-provider-card="work"]');
    expect(card?.querySelector('input[placeholder="grok"]')).not.toBeNull();
    expect(card?.textContent).toContain(
      "set the binary path above or add it to PATH, then refresh.",
    );
  });

  it("keeps provider configuration behind a disclosure that opens for providers needing attention", () => {
    const grok = makeSettingsProvider({ instanceId: "grok", driver: "grok", displayName: "Grok" });
    const brokenGrok = makeSettingsProvider({
      instanceId: "work",
      driver: "grok",
      displayName: "Work",
      status: "error",
      message: "Grok exited with code 1",
    });
    useCockpitStore.setState({ settings: makeSettings(), providers: [grok, brokenGrok] });
    act(() => {
      root.render(<SettingsModal open tab="providers" onTabChange={vi.fn()} onClose={vi.fn()} />);
    });

    const disclosure = (key: string) => {
      const card = container.querySelector(`[data-provider-card="${key}"]`)!;
      const button = card.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
      const panel = container.querySelector<HTMLElement>(
        `#${button.getAttribute("aria-controls")}`,
      )!;
      return { card, button, panel };
    };

    const ready = disclosure("grok");
    expect(ready.card.getAttribute("data-tone")).toBe("ready");
    expect(ready.button.getAttribute("aria-expanded")).toBe("false");
    expect(ready.panel.hidden).toBe(true);
    expect(ready.panel.querySelector('input[placeholder="grok"]')).not.toBeNull();
    act(() => {
      ready.button.click();
    });
    expect(ready.button.getAttribute("aria-expanded")).toBe("true");
    expect(ready.panel.hidden).toBe(false);

    const broken = disclosure("work");
    expect(broken.card.getAttribute("data-tone")).toBe("fail");
    expect(broken.button.getAttribute("aria-expanded")).toBe("true");
    expect(broken.panel.hidden).toBe(false);
    const path = broken.panel.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    act(() => path.focus());
    act(() => useCockpitStore.setState({ providers: [grok, { ...brokenGrok, status: "ready" }] }));
    expect(broken.panel.hidden).toBe(false);
    expect(document.activeElement).toBe(path);
    act(() => {
      broken.button.click();
    });
    expect(broken.panel.hidden).toBe(true);

    const jump = container.querySelector('[aria-label="Jump to provider"]')!;
    act(() => {
      findButtonByText(jump, "Work")!.click();
    });
    expect(document.activeElement).toBe(broken.card);
  });
});

describe("provider settings target navigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  afterEach(() => {
    clearProviderSettingsTarget();
  });

  function renderConnectedModal() {
    function Harness() {
      const open = useCockpitStore((state) => state.settingsModalOpen);
      const tab = useCockpitStore((state) => state.settingsModalTab);
      const setTab = useCockpitStore((state) => state.setSettingsModalTab);
      const close = useCockpitStore((state) => state.closeSettingsModal);
      return <SettingsModal open={open} tab={tab} onTabChange={setTab} onClose={close} />;
    }
    act(() => {
      root.render(<Harness />);
    });
  }

  it("restores the generic diagnostics trigger even if the workspace becomes inert before mount", () => {
    const button = document.createElement("button");
    document.body.appendChild(button);
    try {
      button.focus();
      requestGridSettings("general", button, useCockpitStore.getState().openSettingsModal);
      button.blur();
      renderConnectedModal();
      expect(document.activeElement).not.toBe(button);
      act(() => useCockpitStore.getState().closeSettingsModal());
      expect(document.activeElement).toBe(button);
    } finally {
      button.remove();
    }
  });

  it("targets an exact instance in Connections or Limits & routing, restores focus on close, and resets intent for generic opens", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Inspect provider";
    document.body.appendChild(trigger);
    trigger.focus();

    const settings = makeSettings();
    const providers = [
      makeSettingsProvider({ instanceId: "codex", driver: "codex", displayName: "Codex Personal" }),
      makeSettingsProvider({
        instanceId: "codex-work",
        driver: "codex",
        displayName: "Codex Work",
      }),
      makeSettingsProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
      }),
    ];
    useCockpitStore.setState({
      settings,
      providers,
      settingsModalOpen: false,
      settingsModalTab: "general",
      getQuotaPools: vi.fn().mockResolvedValue([]),
    });

    try {
      renderConnectedModal();

      // Target the second Codex instance specifically -> focuses codex-work, not codex.
      act(() => {
        requestProviderSettings("codex-work", "connections");
        // App makes the workspace inert before the lazy Settings content can capture focus.
        trigger.blur();
      });
      const codexCard = container.querySelector<HTMLElement>('[data-provider-card="codex"]')!;
      const workCard = container.querySelector<HTMLElement>('[data-provider-card="codex-work"]')!;
      expect(document.activeElement).toBe(workCard);
      expect(workCard.dataset.targeted).toBe("true");
      expect(workCard.dataset.providerInstance).toBe("codex-work");
      expect(codexCard.dataset.targeted).toBeUndefined();
      expect(codexCard.textContent).toContain("codex");
      expect(workCard.textContent).toContain("codex-work");

      // While already open on Providers, jump directly to Limits & routing.
      act(() => {
        requestProviderSettings("claudeAgent", "limits");
      });
      const limitsPanel = container.querySelector<HTMLElement>("#settings-section-limits")!;
      const limitsFocus = container.querySelector<HTMLElement>(
        '[data-limits-focus-target="true"]',
      )!;
      expect(limitsPanel.hidden).toBe(false);
      expect(document.activeElement).toBe(limitsFocus);
      expect(limitsFocus.dataset.targetedInstance).toBe("claudeAgent");
      expect(limitsFocus.textContent).toContain("Reviewing claudeAgent");
      expect(limitsFocus.textContent).toContain("Failover settings are shared across providers.");

      // Closing restores focus to the triggering button and resets intent.
      act(() => {
        useCockpitStore.getState().closeSettingsModal();
      });
      expect(document.activeElement).toBe(trigger);

      // Subsequent generic open lands on Connections with no stale card highlight.
      act(() => {
        useCockpitStore.getState().openSettingsModal("providers");
      });
      expect(container.querySelector<HTMLElement>("#settings-section-connections")!.hidden).toBe(
        false,
      );
      expect(container.querySelector('[data-targeted="true"]')).toBeNull();
    } finally {
      trigger.remove();
    }
  });

  it("preserves provider settings target under React StrictMode mount replay", () => {
    const settings = makeSettings();
    const providers = [
      makeSettingsProvider({ instanceId: "codex", driver: "codex", displayName: "Codex" }),
    ];
    useCockpitStore.setState({
      settings,
      providers,
      settingsModalOpen: false,
      settingsModalTab: "general",
      getQuotaPools: vi.fn().mockResolvedValue([]),
      subscribeProviderAuth: vi.fn(),
      unsubscribeProviderAuth: vi.fn(),
    });

    function StrictConnectedHarness() {
      const open = useCockpitStore((state) => state.settingsModalOpen);
      const tab = useCockpitStore((state) => state.settingsModalTab);
      const setTab = useCockpitStore((state) => state.setSettingsModalTab);
      const close = useCockpitStore((state) => state.closeSettingsModal);
      return (
        <StrictMode>
          {open ? <SettingsModal open tab={tab} onTabChange={setTab} onClose={close} /> : null}
        </StrictMode>
      );
    }

    act(() => {
      requestProviderSettings("codex", "limits");
    });
    act(() => {
      root.render(<StrictConnectedHarness />);
    });

    const limitsPanel = container.querySelector<HTMLElement>("#settings-section-limits")!;
    const limitsFocus = container.querySelector<HTMLElement>('[data-limits-focus-target="true"]')!;
    expect(limitsPanel.hidden).toBe(false);
    expect(limitsFocus.dataset.targetedInstance).toBe("codex");
    expect(document.activeElement).toBe(limitsFocus);

    act(() => {
      useCockpitStore.getState().closeSettingsModal();
    });
    act(() => {
      useCockpitStore.getState().openSettingsModal("providers");
    });
    expect(container.querySelector<HTMLElement>("#settings-section-connections")!.hidden).toBe(
      false,
    );
    expect(container.querySelector('[data-targeted="true"]')).toBeNull();
  });

  it("preserves unsaved edits across Connections/Limits navigation and multiple instances sharing a driver", async () => {
    const settings = makeSettings({
      providerInstances: {
        grok: {
          driver: "grok",
          displayName: "Grok Primary",
          enabled: true,
          config: { binaryPath: "/usr/bin/grok" },
        },
        "grok-work": {
          driver: "grok",
          displayName: "Grok Work",
          enabled: true,
          config: { binaryPath: "/opt/grok-work" },
        },
        deepseek: {
          driver: "deepseek",
          displayName: "DeepSeek Primary",
          enabled: true,
          config: { binaryPath: "/usr/bin/dsh" },
        },
        "deepseek-work": {
          driver: "deepseek",
          displayName: "DeepSeek Work",
          enabled: true,
          config: { binaryPath: "/opt/dsh-work" },
        },
      },
    });
    const providers = [
      makeSettingsProvider({ instanceId: "grok", driver: "grok", displayName: "Grok Primary" }),
      makeSettingsProvider({ instanceId: "grok-work", driver: "grok", displayName: "Grok Work" }),
      makeSettingsProvider({
        instanceId: "deepseek",
        driver: "deepseek",
        displayName: "DeepSeek Primary",
      }),
      makeSettingsProvider({
        instanceId: "deepseek-work",
        driver: "deepseek",
        displayName: "DeepSeek Work",
      }),
    ];
    const updateSettings = vi.fn().mockResolvedValue(settings);
    const refreshProviders = vi.fn().mockResolvedValue(providers);
    useCockpitStore.setState({
      settings,
      providers,
      settingsModalOpen: true,
      settingsModalTab: "providers",
      updateSettings,
      refreshProviders,
      getQuotaPools: vi.fn().mockResolvedValue([]),
    });

    renderConnectedModal();

    const grokCard = container.querySelector<HTMLElement>('[data-provider-card="grok"]')!;
    const grokWorkCard = container.querySelector<HTMLElement>('[data-provider-card="grok-work"]')!;
    const dsCard = container.querySelector<HTMLElement>('[data-provider-card="deepseek"]')!;
    const dsWorkCard = container.querySelector<HTMLElement>(
      '[data-provider-card="deepseek-work"]',
    )!;

    const grokInput = grokCard.querySelector<HTMLInputElement>('input[placeholder="grok"]')!;
    const grokWorkInput = grokWorkCard.querySelector<HTMLInputElement>(
      'input[placeholder="grok"]',
    )!;
    const dsKeyInput = dsCard.querySelector<HTMLInputElement>(
      'input[aria-label="DeepSeek API key"]',
    )!;
    const dsWorkKeyInput = dsWorkCard.querySelector<HTMLInputElement>(
      'input[aria-label="DeepSeek API key"]',
    )!;

    act(() => {
      setInputValue(grokInput, "/custom/grok-primary");
      setInputValue(grokWorkInput, "/custom/grok-work");
      setInputValue(dsKeyInput, "sk-primary-draft");
      setInputValue(dsWorkKeyInput, "sk-work-draft");
    });

    // Jump to Limits & routing and back to each instance -> every unsaved edit survives.
    act(() => {
      requestProviderSettings("grok-work", "limits");
    });
    expect(container.querySelector<HTMLElement>("#settings-section-limits")!.hidden).toBe(false);

    act(() => {
      requestProviderSettings("grok", "connections");
    });
    expect(document.activeElement).toBe(grokCard);
    expect(grokInput.value).toBe("/custom/grok-primary");
    expect(grokWorkInput.value).toBe("/custom/grok-work");
    expect(dsKeyInput.value).toBe("sk-primary-draft");
    expect(dsWorkKeyInput.value).toBe("sk-work-draft");

    // Saving grok primary writes only grok primary and leaves grok-work's unsaved edit intact.
    await act(async () => {
      findButtonByText(grokCard, /^Save$/)!.click();
    });
    expect(updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        providerInstanceMutation: expect.objectContaining({
          instanceId: "grok",
          instance: expect.objectContaining({ config: { binaryPath: "/custom/grok-primary" } }),
        }),
      }),
    );
    expect(grokWorkInput.value).toBe("/custom/grok-work");
    expect(dsKeyInput.value).toBe("sk-primary-draft");
    expect(dsWorkKeyInput.value).toBe("sk-work-draft");
  });

  it.each([
    ["localhost", "openExternal"],
    ["127.0.0.1", "openExternal"],
    ["::1", "openExternal"],
    ["[::1]", "openExternal"],
    ["127.0.0.2", "window.open"],
    ["[::ffff:7f00:1]", "window.open"],
    ["localhost.", "window.open"],
  ] as const)("routes Google sign-in on hostname %s via %s", async (hostname, expectedRoute) => {
    const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=loopback-check";
    const provider = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [],
    });
    const authState: WireProviderAuthState = {
      instanceId: "antigravity",
      phase: "waiting",
      flowId: "flow-loopback-1",
      authorizationUrl: authUrl,
      expiresAt: T0,
      message: "Open Google sign-in.",
      interaction: {
        type: "credentials",
        id: "flow-loopback-1",
        fields: [{ name: "code", label: "Authorization code", secret: false }],
      },
    };
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const windowOpenSpy = vi.spyOn(window, "open").mockReturnValue(null);

    useCockpitStore.setState({ openExternal });

    const originalLocation = window.location;
    vi.stubGlobal("location", { ...originalLocation, hostname });
    try {
      act(() => {
        root.render(
          <AntigravityAuthControls
            instanceId="antigravity"
            provider={provider}
            authState={authState}
          />,
        );
      });
      const openLinkBtn = findButtonByText(container, "Open Google sign-in")!;
      await act(async () => {
        openLinkBtn.click();
      });
      if (expectedRoute === "openExternal") {
        expect(openExternal).toHaveBeenCalledTimes(1);
        expect(openExternal).toHaveBeenCalledWith(authUrl);
        expect(windowOpenSpy).not.toHaveBeenCalled();
      } else {
        expect(windowOpenSpy).toHaveBeenCalledTimes(1);
        expect(windowOpenSpy).toHaveBeenCalledWith(authUrl, "_blank", "noopener,noreferrer");
        expect(openExternal).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
      windowOpenSpy.mockRestore();
    }
  });

  it("keeps Antigravity sign-in buttons disabled when provider is disabled without auto-enabling", async () => {
    const provider = makeSettingsProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: false,
      status: "disabled",
      auth: { status: "unauthenticated" },
      models: [],
    });
    const authState: WireProviderAuthState = {
      instanceId: "antigravity",
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [
        { id: "oauth-personal", name: "Sign in with Google", description: null, type: "agent" },
        {
          id: "agy-cli-import",
          name: "Use agy CLI sign-in",
          description: null,
          type: "agent",
          accountEmail: "dev@example.com",
        },
      ],
    };
    const updateSettings = vi.fn().mockResolvedValue(null);
    const startProviderAuth = vi.fn().mockResolvedValue(authState);
    useCockpitStore.setState({ updateSettings, startProviderAuth });

    act(() => {
      root.render(
        <AntigravityAuthControls
          instanceId="antigravity"
          provider={provider}
          authState={authState}
        />,
      );
    });

    const googleBtn = findButtonByText(container, "Sign in with Google")!;
    const importBtn = findButtonByText(container, "Use agy CLI sign-in")!;
    expect(googleBtn.disabled).toBe(true);
    expect(importBtn.disabled).toBe(true);
    await act(async () => {
      googleBtn.click();
      importBtn.click();
    });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(startProviderAuth).not.toHaveBeenCalled();
  });
});
