import type {
  WireLocalAuthSessionState,
  WirePullRequestChecks,
  WirePullRequestSummary,
  WireServerConfig,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  findButton,
  findButtonByText,
  makeProvider,
  makeThreadShell,
  setNativeValue,
  T0,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { AddProjectModal, detectAddProjectInput } from "./AddProjectModal.tsx";
import { AuthGate } from "./AuthGate.tsx";
import { AuthTokenForm } from "./AuthTokenForm.tsx";
import { GitHobotnicaDraftBanner, GitHobotnicaDraftStrip } from "./GitHobotnicaDraftUI.tsx";
import { PanelErrorBoundary } from "./PanelErrorBoundary.tsx";
import {
  AntigravityAuthControls,
  DeepSeekConfigControls,
  GlmConfigControls,
} from "./ProviderInstanceConfigForm.tsx";
import { PullRequestPill, stateLabel } from "./PullRequestPill.tsx";
import { formatOpenPullRequestLabel, PullRequestPopover } from "./PullRequestPopover.tsx";
import { RemoveProjectConfirm } from "./RemoveProjectConfirm.tsx";
import { ServerRuntimeSection } from "./ServerRuntimeSection.tsx";

async function switchLanguage(next: "en" | "sr-Cyrl") {
  await act(async () => {
    await setLanguage(next);
  });
}

function ThrowingChild({ message }: { readonly message: string }): ReactNode {
  throw new Error(message);
}

describe("projects domain Serbian Cyrillic localization", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(async () => {
    await switchLanguage("en");
  });

  afterEach(async () => {
    await switchLanguage("en");
  });

  it("switches AuthGate and AuthTokenForm live while keeping external errors and CLI commands intact", async () => {
    const unauthSession: WireLocalAuthSessionState = { authenticated: false, mode: "local" };
    useCockpitStore.setState({
      authStatus: "unknown",
      initialize: vi.fn(async () => unauthSession),
    });

    act(() => {
      root.render(
        <AuthGate>
          <div>Authorized</div>
        </AuthGate>,
      );
    });
    expect(container.textContent).toContain("Connecting to local orchestration server...");
    expect(container.textContent).toContain("Хоботница");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Повезивање са локалним сервером оркестрације...");

    await switchLanguage("en");
    expect(container.textContent).toContain("Connecting to local orchestration server...");

    useCockpitStore.setState({
      lastError: "ECONNREFUSED 127.0.0.1:3873",
      initialize: vi.fn(async () => unauthSession),
    });

    act(() => {
      root.render(<AuthTokenForm />);
    });
    expect(container.textContent).toContain("Local owner token");
    expect(container.textContent).toContain("ECONNREFUSED 127.0.0.1:3873");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Локални токен власника");
    expect(container.textContent).toContain("Пријави се");
    expect(container.textContent).toContain("hobotnica open");
    expect(container.textContent).toContain("ECONNREFUSED 127.0.0.1:3873");
    const tokenInput = container.querySelector<HTMLInputElement>("#cockpit-owner-token");
    expect(tokenInput?.placeholder).toBe("Налепите локални токен власника");
  });

  it("switches ServerRuntimeSection live and preserves build identifiers and CLI command", async () => {
    const config = {
      cwd: "/tmp/work",
      availableEditors: [],
      providers: [],
      buildInfo: {
        commitSha: "abcdef1234567890",
        artifactId: "build-42",
        serviceManaged: false,
        stagedCommitSha: "9876543210fedcba",
        stagedArtifactId: "build-43",
      },
      drainState: { draining: false, activeRuns: 0, activeCommands: 0, activeRequests: 0 },
    } as unknown as WireServerConfig;
    useCockpitStore.setState((state) => ({
      serverConfig: {
        ...state.serverConfig,
        config,
      },
    }));

    act(() => {
      root.render(<ServerRuntimeSection onActionError={vi.fn()} />);
    });
    expect(container.textContent).toContain("Server runtime");
    expect(container.textContent).toContain("Running build");
    expect(container.textContent).toContain("hobotnica update activate");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Извршно окружење сервера");
    expect(container.textContent).toContain("Покренута верзија");
    expect(container.textContent).toContain("Припремљена верзија");
    expect(container.textContent).toContain("abcdef1");
    expect(container.textContent).toContain("build-42");
    expect(container.textContent).toContain("hobotnica update activate");
  });

  it("switches RemoveProjectConfirm live while keeping project title, path, and external errors intact", async () => {
    const deleteProject = vi.fn().mockRejectedValueOnce(new Error("SQLITE_BUSY: database locked"));
    useCockpitStore.setState({ deleteProject });

    act(() => {
      root.render(
        <RemoveProjectConfirm
          project={{ id: "proj-1", title: "acme-core", workspaceRoot: "/srv/acme-core" }}
          onCancel={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("Remove acme-core from Hobotnica?");

    const removeButton = findButtonByText(container, "Remove project");
    await act(async () => {
      removeButton?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("SQLITE_BUSY: database locked");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Уклонити acme-core из Хоботнице?");
    expect(container.textContent).toContain("/srv/acme-core");
    expect(container.textContent).toContain("Откажи");
    expect(container.textContent).toContain("Уклони пројекат");
    expect(container.textContent).toContain("SQLITE_BUSY: database locked");
  });

  it("switches GitHobotnicaDraftStrip and GitHobotnicaDraftBanner live while keeping draft and thread titles intact", async () => {
    useCockpitStore.setState((state) => ({
      activeThreadId: "thread-1",
      shell: {
        ...state.shell,
        threadsById: {
          "thread-1": makeThreadShell("thread-1", {
            projectId: "proj-1",
            title: "Fix OAuth callback",
          }),
          "thread-2": makeThreadShell("thread-2", {
            projectId: "proj-1",
            title: "Refactor billing worker",
          }),
        },
      },
      pendingGitHobotnicaDrafts: [
        {
          id: "draft-1",
          type: "insertDraft",
          kind: "pr_comment",
          source: "githobotnica",
          receivedAt: T0,
          title: "PR #99 review comment",
          content: "Please check edge case",
          targetThreadId: "thread-1",
          candidateThreadIds: ["thread-1"],
          untrustedExternal: true,
        },
        {
          id: "draft-2",
          type: "insertDraft",
          kind: "diff_hunk",
          source: "githobotnica",
          receivedAt: T0,
          title: "Diff hunk from src/auth.ts",
          content: "diff",
          targetThreadId: "thread-2",
          candidateThreadIds: ["thread-2"],
          untrustedExternal: false,
        },
      ],
    }));

    act(() => {
      root.render(
        <div>
          <GitHobotnicaDraftBanner />
          <GitHobotnicaDraftStrip threadId="thread-1" />
        </div>,
      );
    });
    expect(container.textContent).toContain("Insert into draft");
    expect(container.textContent).toContain("Open thread");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Уметни у нацрт");
    expect(container.textContent).toContain("Спољни");
    expect(container.textContent).toContain("Отвори нит");
    expect(container.textContent).toContain("PR #99 review comment");
    expect(container.textContent).toContain("Diff hunk from src/auth.ts");
    expect(container.textContent).toContain("Refactor billing worker");
  });

  it("switches PanelErrorBoundary fallback live while mounted and keeps runtime error message intact", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    act(() => {
      root.render(
        <PanelErrorBoundary panelName="Settings">
          <ThrowingChild message="TypeError: cannot read properties of undefined" />
        </PanelErrorBoundary>,
      );
    });
    expect(container.textContent).toContain("Panel failed to load");
    expect(container.textContent).toContain("Reload app");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Учитавање панела није успело");
    expect(container.textContent).toContain("Поново учитај апликацију");
    expect(container.textContent).toContain("Покушај поново");
    expect(container.textContent).toContain("TypeError: cannot read properties of undefined");

    await switchLanguage("en");
    expect(container.textContent).toContain("Panel failed to load");
  });

  it("switches PullRequestPill, PullRequestPopover, and Serbian counted file forms while keeping repo/PR text intact", async () => {
    const link: WireThreadPullRequestLink = {
      host: "github.com",
      repository: "acme/hobotnica",
      number: 42,
      url: "https://github.com/acme/hobotnica/pull/42",
      stack: null,
      source: "manual",
      linkedAt: T0,
      snapshot: {
        state: "open",
        isDraft: false,
        title: "Add streaming parser",
        checksState: "failing",
        reviewDecision: "changes-requested",
        mergeability: "conflicting",
        headBranch: "feat/stream-parser",
        baseBranch: "main",
        additions: 120,
        deletions: 14,
        changedFiles: 3,
        updatedAt: T0,
        syncedAt: T0,
      },
    };

    const makeSummary = (changedFiles: number): WirePullRequestSummary => ({
      projectId: "proj-1",
      provider: "github",
      repository: "acme/hobotnica",
      number: 42,
      url: link.url,
      state: "open",
      isDraft: false,
      title: "Add streaming parser",
      headBranch: "feat/stream-parser",
      baseBranch: "main",
      headSha: "deadbeef1234",
      checksState: "failing",
      reviewDecision: "changes-requested",
      mergeability: "conflicting",
      additions: 120,
      deletions: 14,
      changedFiles,
      updatedAt: T0,
    });

    const checks: WirePullRequestChecks = {
      state: "open",
      checks: [
        {
          name: "ci/vitest-unit",
          status: "failure",
          required: true,
          description: null,
          url: null,
        },
      ],
    };

    useCockpitStore.setState({
      getPullRequestSummary: vi.fn(async () => makeSummary(3)),
      getPullRequestChecks: vi.fn(async () => checks),
    });

    act(() => {
      root.render(
        <PullRequestPill
          thread={{
            id: "thread-1",
            projectId: "proj-1",
            updatedAt: T0,
            pullRequests: [link],
          }}
        />,
      );
    });

    expect(stateLabel("open", false)).toBe("open");
    expect(formatOpenPullRequestLabel(link.url)).toBe("Open on GitHub");

    await switchLanguage("sr-Cyrl");
    expect(stateLabel("open", false)).toBe("отворен");
    expect(stateLabel("open", true)).toBe("нацрт");
    expect(formatOpenPullRequestLabel(link.url)).toBe("Отвори на GitHub-у");
    expect(formatOpenPullRequestLabel("https://gitlab.com/acme/repo/-/merge_requests/1")).toBe(
      "Отвори на GitLab-у",
    );
    expect(formatOpenPullRequestLabel("https://codeberg.org/acme/repo/pulls/1")).toBe("Отвори PR");

    const trigger = container.querySelector<HTMLButtonElement>("button");
    expect(trigger?.getAttribute("aria-label")).toContain("Захтев за спајање #42 (отворен)");
    expect(trigger?.getAttribute("aria-label")).toContain("Провере: неуспешне");

    for (const [count, expectedSr] of [
      [1, "1 датотека"],
      [2, "2 датотеке"],
      [5, "5 датотека"],
      [21, "21 датотека"],
      [22, "22 датотеке"],
    ] as const) {
      useCockpitStore.setState({
        getPullRequestSummary: vi.fn(async () => makeSummary(count)),
        getPullRequestChecks: vi.fn(async () => checks),
      });
      await act(async () => {
        root.render(
          <PullRequestPopover
            triggerRef={createRef()}
            popoverRef={createRef()}
            projectId="proj-1"
            links={[
              {
                ...link,
                snapshot: { ...link.snapshot!, changedFiles: count },
              },
            ]}
            onClose={vi.fn()}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain(expectedSr);
      expect(container.textContent).toContain("Add streaming parser");
      expect(container.textContent).toContain("acme/hobotnica");
      expect(container.textContent).toContain("feat/stream-parser");
      expect(container.textContent).toContain("ci/vitest-unit");
      expect(container.textContent).toContain("обавезно");
      expect(container.textContent).toContain("Тражене измене");
      expect(container.textContent).toContain("У сукобу");
      expect(container.textContent).toContain("Ажурирај грану");
    }
  });

  it("switches ProviderInstanceConfigForm controls and validation feedback live while preserving external messages", async () => {
    const provider = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "unauthenticated" },
      models: [],
    });

    act(() => {
      root.render(
        <div>
          <AntigravityAuthControls
            instanceId="antigravity"
            provider={provider}
            authState={{
              instanceId: "antigravity",
              phase: "failed",
              message: "Upstream OAuth token revoked",
              flowId: null,
              authorizationUrl: null,
              expiresAt: null,
            }}
          />
          <GlmConfigControls
            glmId="glm"
            provider={null}
            existingInstance={undefined}
            settingsLoaded={true}
            conflictDriver={null}
            pending={false}
            onPendingChange={vi.fn()}
          />
          <DeepSeekConfigControls
            deepseekId="deepseek"
            provider={null}
            existingInstance={undefined}
            settingsLoaded={true}
            conflictDriver={null}
            pending={false}
            onPendingChange={vi.fn()}
          />
        </div>,
      );
    });

    const sessionsInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="DeepSeek sessions per process"]',
    );
    expect(sessionsInput).not.toBeNull();
    act(() => {
      setNativeValue(sessionsInput!, "999");
    });
    const saveButton = findButton(container, "Save");
    expect(saveButton).toBeDefined();
    await act(async () => {
      saveButton!
        .closest("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Sessions per process must be a whole number 1-128.");
    expect(container.textContent).toContain("Upstream OAuth token revoked");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain(
      "Број сесија по процесу мора бити цео број од 1 до 128.",
    );
    expect(container.textContent).toContain("Пријави се преко Google-а");
    expect(container.textContent).toContain("Сачувај и тестирај");
    expect(container.textContent).toContain("Сачувај");
    expect(container.textContent).toContain("npm i -g @deepseek-ai/dsh");
    expect(container.textContent).toContain("Upstream OAuth token revoked");
  });

  it("switches AddProjectModal sources, smart match, and footer hints live", async () => {
    act(() => {
      root.render(<AddProjectModal open={true} onClose={vi.fn()} />);
    });
    expect(container.textContent).toContain("Add project");
    expect(container.textContent).toContain("New project");
    expect(detectAddProjectInput("acme/hobotnica")?.label).toBe("GitHub repository");

    const filterInput = container.querySelector<HTMLInputElement>("input");
    act(() => {
      setNativeValue(filterInput!, "acme/hobotnica");
    });
    expect(container.textContent).toContain("Open acme/hobotnica in GitHub repository");

    await switchLanguage("sr-Cyrl");
    expect(container.textContent).toContain("Додај пројекат");
    expect(container.textContent).toContain("Нови пројекат");
    expect(container.textContent).toContain("Локална фасцикла");
    expect(container.textContent).toContain("Git URL");
    expect(container.textContent).toContain("Отвори acme/hobotnica у GitHub репозиторијум");
    expect(detectAddProjectInput("/tmp/work")?.label).toBe("Локална фасцикла");
    expect(detectAddProjectInput("acme/hobotnica")?.label).toBe("GitHub репозиторијум");

    await switchLanguage("en");
    expect(container.textContent).toContain("Add project");
    expect(container.textContent).toContain("Open acme/hobotnica in GitHub repository");
  });
});
