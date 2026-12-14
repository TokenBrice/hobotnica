import { formatQuotaWindowLabel, formatResetDuration } from "../../state/quotaDisplay.ts";
import type {
  WireServerConfig,
  WireServerSettings,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../../state/serverConfigReducer.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import {
  makeClaudeProvider,
  makeNavThread,
  makePause,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  T0,
  T0_MS,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import {
  formatAge,
  planRoster,
  readQuota,
  selectGridWorkload,
  sourceFromKey,
} from "./gridWorkload.ts";
import { NeuralGridView } from "./NeuralGridView.tsx";

const REVIEW_ROSTER: WireTeamRoster = {
  id: "review-council",
  name: "Review Council",
  keywords: ["review council"],
  maxParallel: 1,
  wakePolicy: "first_failure_or_all",
  seats: [
    {
      id: "seat-1",
      label: "critic",
      count: 2,
      target: { providerInstanceId: "codex", model: "gpt-6.2-astra" },
      runtimeMode: "full-access",
      isolation: "worktree",
    },
    {
      id: "seat-2",
      target: { providerInstanceId: "gemini" },
      interactionMode: "plan",
    },
    {
      id: "seat-3",
      label: "helper",
      isolation: "shared",
      runtimeMode: "auto-accept-edits",
    },
  ],
};

function makeSettings(overrides: Partial<WireServerSettings> = {}): WireServerSettings {
  return {
    quotaFailoverMode: "cross-provider",
    defaultModelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    quotaFailoverChain: [{ instanceId: "claudeAgent", model: "claude-opus-4-6" }],
    teamRosters: [REVIEW_ROSTER],
    waylandPresence: true,
    ...overrides,
  } as unknown as WireServerSettings;
}

describe("Neural Grid localization helpers", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("translates known quota window labels, durations, ages and plan warnings while keeping arbitrary data intact", async () => {
    const antigravity = makeProvider({
      instanceId: "antigravity",
      displayName: "Antigravity Personal",
      driver: "antigravity",
      dashboardUsageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "gemini-5h",
            label: "Gemini 5h",
            kind: "session",
            usedPercent: 10,
            windowDurationMins: 300,
          },
          {
            id: "third-party-weekly",
            label: "Claude/GPT weekly",
            kind: "weekly",
            usedPercent: 95,
            windowDurationMins: 10080,
          },
        ],
      },
    });
    const unavailable = makeProvider({
      instanceId: "away",
      displayName: "Away CLI",
      availability: "unavailable",
      unavailableReason: "binary not on PATH",
    });

    await setLanguage("sr-Cyrl");

    expect(sourceFromKey("inherited", []).label).toBe("Наслеђено");
    expect(sourceFromKey("unknown", []).label).toBe("Непознат провајдер");
    expect(sourceFromKey("instance:antigravity", [antigravity]).label).toBe("Antigravity Personal");

    expect(formatQuotaWindowLabel("Gemini 5h")).toBe("Gemini 5ч");
    expect(formatQuotaWindowLabel("Gemini weekly")).toBe("Gemini недељно");
    expect(formatQuotaWindowLabel("Claude/GPT 5h")).toBe("Claude/GPT 5ч");
    expect(formatQuotaWindowLabel("Claude/GPT weekly")).toBe("Claude/GPT недељно");
    expect(formatQuotaWindowLabel("Session")).toBe("Сесија");
    expect(formatQuotaWindowLabel("Monthly credit limit")).toBe("Месечни кредитни лимит");
    expect(formatQuotaWindowLabel("Weekly · Sonnet")).toBe("Недељно · Sonnet");
    expect(formatQuotaWindowLabel("Custom Org Pool")).toBe("Custom Org Pool");

    expect(formatResetDuration("now")).toBe("сада");
    expect(formatResetDuration("<1m")).toBe("<1м");
    expect(formatResetDuration("2h 10m")).toBe("2ч 10м");
    expect(formatResetDuration("3d 4h")).toBe("3д 4ч");
    expect(formatResetDuration("custom-token")).toBe("custom-token");

    expect(formatAge(T0, T0_MS + 10_000)).toBe("управо сада");
    expect(formatAge(T0, T0_MS + 5 * 60_000)).toBe("пре 5 мин");
    expect(formatAge(T0, T0_MS + 1 * 3_600_000)).toBe("пре 1 сат");
    expect(formatAge(T0, T0_MS + 3 * 3_600_000)).toBe("пре 3 сата");
    expect(formatAge(T0, T0_MS + 5 * 3_600_000)).toBe("пре 5 сати");
    expect(formatAge(T0, T0_MS + 3 * 86_400_000)).toBe("пре 3 дана");

    expect(readQuota(makeProvider()).word).toBe("Квота непозната");
    expect(readQuota(makeProvider({ auth: { status: "unauthenticated" } })).word).toBe(
      "Није пријављено",
    );
    expect(
      readQuota(
        makeProvider({
          usageLimits: { checkedAt: T0, windows: [], unavailable: { reason: "unsupported" } },
        }),
      ).word,
    ).toBe("Овај CLI не пријављује квоту");

    const plan = planRoster(
      {
        id: "r",
        name: "Custom Roster",
        keywords: ["r"],
        seats: [
          { id: "s1", target: { providerInstanceId: "antigravity", model: "claude-opus" } },
          {
            id: "s2",
            target: { providerInstanceId: "away" },
            runtimeMode: "approval-required",
            isolation: "shared",
          },
        ],
      },
      [antigravity, unavailable],
    );
    expect(plan.slots[0]!.label).toBe("Место 1");
    expect(plan.slots[1]!.modelLabel).toBe("Подразумевани модел");
    expect(plan.slots[1]!.access).toBe("потребно одобрење");
    expect(plan.warnings.map((w) => w.message)).toEqual([
      "Antigravity Personal не садржи модел claude-opus",
      "Antigravity Personal има још 5% у прозору Claude/GPT недељно",
      "Away CLI није доступан: binary not on PATH",
      "Место 2 уписује у заједничку радну копију",
    ]);

    const workload = selectGridWorkload(
      {
        shell: createInitialShellState(),
        activeThread: createInitialActiveThreadState(),
        subagentTelemetryByKey: {
          orphan: makeTelemetryEntry({
            key: "orphan",
            subagentId: "orphan",
            owningThreadId: "t-x",
          }),
        },
        threadSubagentsByThreadId: {},
        providers: [antigravity],
      },
      null,
    );
    expect(workload.consumers[0]!.projectTitle).toBe("Власник није учитан");

    await setLanguage("en");
    expect(sourceFromKey("inherited", []).label).toBe("Inherited");
    expect(formatQuotaWindowLabel("Claude/GPT weekly")).toBe("Claude/GPT weekly");
    expect(formatAge(T0, T0_MS + 3 * 3_600_000)).toBe("3h ago");
  });
});

describe("NeuralGridView live language switching", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(async () => {
    await act(async () => setLanguage("en"));
  });

  it("switches live load, inspector, diagnostics and roster preview between English and Serbian Cyrillic while mounted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 60_000);
    try {
      const codex = makeProvider({
        instanceId: "codex",
        displayName: "Codex",
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "5h",
              kind: "session",
              label: "Session",
              usedPercent: 88,
              resetsAt: new Date(T0_MS + 130 * 60_000).toISOString(),
            },
          ],
        },
      });
      const antigravity = makeProvider({
        instanceId: "antigravity",
        displayName: "Antigravity",
        driver: "antigravity",
        dashboardUsageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "gemini-5h",
              label: "Gemini 5h",
              kind: "session",
              usedPercent: 10,
              windowDurationMins: 300,
            },
            {
              id: "gemini-weekly",
              label: "Gemini weekly",
              kind: "weekly",
              usedPercent: 40,
              windowDurationMins: 10080,
            },
          ],
        },
      });
      const geminiAuth = makeProvider({
        instanceId: "gemini",
        displayName: "Gemini",
        driver: "gemini",
        auth: { status: "unauthenticated" },
      });
      const claude = makeClaudeProvider();

      const rootA = makeNavThread("root-a", "proj-1", {
        title: "Ship telemetry bridge",
        activeRunId: "run-a",
        status: "running",
        providerInstanceId: "codex",
        branch: "feat/grid-i18n",
      });

      const settings = makeSettings();
      const serverConfig = {
        ...createInitialServerConfigState(),
        config: {
          auth: { policy: "loopback-cookie" },
          settings,
          environment: { serverVersion: "0.9.1" },
          buildInfo: {
            commitSha: "abcdef123456",
            artifactId: "art-1",
            serviceManaged: true,
          },
        } as unknown as WireServerConfig,
      };

      useCockpitStore.setState((state) => ({
        connectionState: "connected",
        providers: [codex, claude, antigravity, geminiAuth],
        settings,
        serverConfig,
        shell: {
          ...state.shell,
          projectsById: {
            "proj-1": makeProject({ id: "proj-1", title: "Alpha" }),
          },
          threadsById: { "root-a": rootA },
        },
        subagentTelemetryByKey: {
          s1: makeTelemetryEntry({
            key: "s1",
            subagentId: "s1",
            owningThreadId: "root-a",
            title: "Backend worker",
            providerInstanceId: "codex",
            origin: "app_owned",
          }),
          s2: makeTelemetryEntry({
            key: "s2",
            subagentId: "s2",
            owningThreadId: "root-a",
            title: "Paused reviewer",
            providerInstanceId: "codex",
            phase: "interrupted",
            workState: "paused",
            pause: makePause(),
          }),
          s3: makeTelemetryEntry({
            key: "s3",
            subagentId: "s3",
            owningThreadId: "root-a",
            title: "Claude helper",
            providerInstanceId: "claudeAgent",
          }),
        },
      }));

      act(() => {
        root.render(<NeuralGridView onOpenBeside={vi.fn()} />);
      });

      const port = (id: string) =>
        container.querySelector<HTMLButtonElement>(`[data-provider-card="${id}"]`)!;
      const inspector = () => container.querySelector<HTMLElement>("[data-grid-inspector]")!;

      // English baseline (always-live board: capacity matrix, routing matrix, failover chain, and roster workbench together)
      expect(container.querySelector(".syn-grid-hero-title")?.textContent).toContain("Neural Grid");
      expect(port("codex").textContent).toContain("5h");
      expect(port("codex").textContent).toContain("12%");
      expect(port("codex").textContent).toContain("Resets in 2h 9m");
      expect(inspector().textContent).toContain("5h resets in 2h 9m");
      expect(inspector().textContent).toContain("Checked 1m ago · provider report");

      // Switch live to Serbian Cyrillic
      await act(async () => setLanguage("sr-Cyrl"));

      expect(container.querySelector(".syn-grid-hero-title")?.textContent).toBe("Неуронска мрежа");
      expect(container.querySelector("[data-grid-scope]")?.getAttribute("aria-label")).toBe(
        "Опсег пројекта",
      );
      expect(container.querySelector('[data-grid-scope] option[value=""]')?.textContent).toBe(
        "Сви пројекти",
      );
      expect(container.querySelector('[data-grid-scope] option[value="proj-1"]')?.textContent).toBe(
        "Alpha",
      );

      // 3x2 Provider Capacity Matrix (all configured providers visible together)
      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("3/4");
      expect(port("codex").textContent).toContain("Codex");
      expect(port("codex").textContent).toContain("5ч");
      expect(port("codex").textContent).toContain("12%");
      expect(port("codex").textContent).toContain("Ресетује се за 2ч 9м");
      expect(port("codex").textContent).toContain("1 корен · 1 место · 1 паузирано");
      expect(port("codex").querySelector("[data-failover-conduit]")?.textContent).toContain(
        "код 429",
      );
      expect(port("antigravity").textContent).toContain("90%");
      expect(port("antigravity").textContent).toContain("60%");
      expect(port("gemini").textContent).toContain("Потребна пријава");
      expect(port("gemini").textContent).toContain("Није пријављено");

      // Source inspector preserves thread/project titles and translates chrome + reset countdown
      expect(inspector().textContent).toContain("Преостала квота");
      expect(inspector().textContent).toContain("CLI у реду");
      expect(inspector().textContent).toContain("5ч се ресетује за 2ч 9м");
      expect(inspector().textContent).toContain("Проверено пре 1 мин · извештај провајдера");
      expect(inspector().textContent).toContain("Примарни");
      expect(inspector().textContent).toContain("Обухваћене нити");
      expect(inspector().textContent).toContain("Ship telemetry bridge");
      expect(inspector().textContent).toContain("Alpha");
      expect(inspector().textContent).toContain("2 од 3 места · корен");
      expect(inspector().textContent).toContain("Отвори поред");

      // Consumer inspector preserves branch and seat names (via Mission x Provider Routing Matrix)
      act(() => container.querySelector<HTMLElement>('[data-grid-consumer="root-a"]')!.click());
      expect(inspector().dataset.gridInspector).toBe("consumer");
      expect(inspector().textContent).toContain("Пројекат · Alpha");
      expect(inspector().textContent).toContain("feat/grid-i18n");
      expect(inspector().textContent).toContain("Расподела по провајдерима");
      expect(inspector().textContent).toContain("Backend worker");
      expect(inspector().textContent).toContain("паузирано");

      // Diagnostics drawer keeps data-guard-row identifiers stable while translating labels
      const diagnostics = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
      expect(diagnostics.querySelector("summary")?.textContent).toContain("Дијагностика");
      expect(diagnostics.querySelector("[data-diagnostics-issues]")?.textContent).toBe("1 проблем");
      expect(diagnostics.querySelector('[data-guard-row="ENDPOINT"] dt')?.textContent).toContain(
        "КРАЈЊА ТАЧКА",
      );
      expect(
        diagnostics.querySelector('[data-guard-row="CLAUDEVILLE BRIDGE"] dt')?.textContent,
      ).toContain("CLAUDEVILLE МОСТ");
      expect(diagnostics.querySelector("[data-bridge-status]")?.textContent).toBe(
        "Локални релеј · Wayland присуство укључено",
      );
      expect(diagnostics.querySelector("[data-service-release]")?.textContent).toContain(
        "Издање сервиса",
      );

      // Always-live Roster Workbench (no mode toggle needed) + plan memo invalidation while mounted
      expect(container.querySelector("[data-roster-architect]")?.textContent).toContain(
        "Радна табла састава",
      );
      expect(
        container.querySelector('[data-wave-spec-hub="review-council"]')?.textContent,
      ).toContain("Review Council");
      expect(
        container.querySelector('[data-wave-spec-hub="review-council"]')?.textContent,
      ).toContain("4 места · 3 слота");
      expect(
        container.querySelector('[data-wave-spec-hub="review-council"]')?.textContent,
      ).toContain("Јави при првој грешци");
      expect(container.querySelector("[data-plan-warnings]")?.textContent).toContain(
        "Codex има још 12% у прозору Сесија",
      );
      expect(container.querySelector("[data-plan-warnings]")?.textContent).toContain(
        "Gemini није пријављен",
      );
      expect(container.querySelector("[data-plan-warnings]")?.textContent).toContain(
        "helper уписује у заједничку радну копију",
      );
      expect(container.querySelector("[data-readiness]")?.textContent).toBe("Проверите 3 ставке");

      // Select a slot directly from the live workbench and inspect localized facts
      act(() => container.querySelector<HTMLElement>('[data-roster-seat-card="seat-1"]')!.click());
      expect(inspector().textContent).toContain("Улога · Пун приступ");
      expect(inspector().textContent).toContain("Сопствено радно стабло");
      expect(inspector().querySelector("[data-slot-order]")?.textContent).toBe(
        "Места 1–2 · 1 у првом таласу, 1 касније",
      );

      // Switching back to English while mounted invalidates memoized plan warnings immediately
      await act(async () => setLanguage("en"));
      expect(container.querySelector("[data-plan-warnings]")?.textContent).toContain(
        "Codex has 12% left in its Session window",
      );
      expect(container.querySelector("[data-plan-warnings]")?.textContent).toContain(
        "Gemini is not authenticated",
      );
      expect(container.querySelector("[data-plan-warnings]")?.textContent).toContain(
        "helper writes in a shared checkout",
      );
      expect(container.querySelector("[data-readiness]")?.textContent).toBe("Check 3 items");
      expect(inspector().querySelector("[data-slot-order]")?.textContent).toBe(
        "Seats 1–2 · 1 first wave, 1 later",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders 6/6 and 12/12 connected posture, exhausted allowances and prepaid states in English and Serbian Cyrillic", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 60_000);
    try {
      const makeSix = (prefix: string) => [
        makeProvider({
          instanceId: `${prefix}glm`,
          driver: "glm",
          displayName: `${prefix}GLM`,
          usageLimits: {
            checkedAt: T0,
            windows: [
              { id: "5h", kind: "session", label: "5h", usedPercent: 12 },
              { id: "7d", kind: "weekly", label: "Weekly", usedPercent: 66 },
            ],
          },
        }),
        makeClaudeProvider({
          instanceId: `${prefix}claude`,
          displayName: `${prefix}Claude`,
          usageLimits: {
            checkedAt: T0,
            windows: [
              {
                id: "7d",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: new Date(T0_MS + 161 * 60_000).toISOString(),
              },
            ],
          },
        }),
        makeProvider({
          instanceId: `${prefix}codex`,
          driver: "codex",
          displayName: `${prefix}Codex`,
          modelRefreshError: "timed out",
        }),
        makeProvider({
          instanceId: `${prefix}codex-work`,
          driver: "codex",
          displayName: `${prefix}Codex Work`,
        }),
        makeProvider({
          instanceId: `${prefix}antigravity`,
          driver: "antigravity",
          displayName: `${prefix}Antigravity`,
          dashboardUsageLimits: {
            checkedAt: T0,
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini 5h",
                usedPercent: 10,
                windowDurationMins: 300,
              },
              {
                id: "gemini-weekly",
                kind: "weekly",
                label: "Gemini weekly",
                usedPercent: 20,
                windowDurationMins: 10080,
              },
              {
                id: "third-party-5h",
                kind: "session",
                label: "Claude/GPT 5h",
                usedPercent: 5,
                windowDurationMins: 300,
              },
              {
                id: "third-party-weekly",
                kind: "weekly",
                label: "Claude/GPT weekly",
                usedPercent: 95,
                windowDurationMins: 10080,
              },
            ],
          },
        }),
        makeProvider({
          instanceId: `${prefix}deepseek`,
          driver: "deepseek",
          displayName: `${prefix}DeepSeek`,
          dashboardBalance: { checkedAt: T0, balance: 34.73, currency: "USD" },
        }),
      ];

      const sixProviders = makeSix("");
      useCockpitStore.setState({
        connectionState: "connected",
        providers: sixProviders,
        settings: makeSettings({
          teamRosters: [
            {
              id: "review",
              name: "Review team",
              keywords: ["review"],
              seats: [
                { id: "s1", label: "checks", count: 4, target: { providerInstanceId: "glm" } },
                { id: "s2", label: "writing", target: { providerInstanceId: "claude" } },
                { id: "s3", label: "evidence", target: { providerInstanceId: "deepseek" } },
              ],
            },
          ],
        }),
      });

      act(() => {
        root.render(<NeuralGridView />);
      });

      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("6/6");
      expect(container.querySelector("[data-grid-exhausted]")?.textContent).toBe("1");
      expect(container.querySelector("[data-grid-refresh-failed]")?.textContent).toBe("1");
      expect(container.querySelector("[data-grid-roster-status]")?.textContent).toBe(
        "Cannot run as planned",
      );
      expect(container.querySelector('[data-provider-card="deepseek"]')?.textContent).toContain(
        "No daily reading",
      );

      await act(async () => setLanguage("sr-Cyrl"));
      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("6/6");
      expect(container.querySelector("[data-grid-exhausted]")?.textContent).toBe("1");
      expect(container.querySelector("[data-grid-refresh-failed]")?.textContent).toBe("1");
      expect(container.querySelector("[data-grid-roster-status]")?.textContent).toBe(
        "Није спремно по плану",
      );
      expect(container.querySelector('[data-provider-card="deepseek"]')?.textContent).toContain(
        "Нема дневног очитавања",
      );
      expect(container.querySelector('[data-provider-card="glm"]')?.textContent).toContain("5ч");
      expect(container.querySelector('[data-provider-card="glm"]')?.textContent).toContain("7д");
      // Healthy translates to "Исправно" (not "Здраво"), and slot flags use crisp remaining copy.
      expect(container.querySelector('[data-provider-card="glm"]')?.textContent).toContain(
        "Исправно",
      );
      expect(container.querySelector('[data-provider-card="glm"]')?.textContent).not.toContain(
        "Здраво",
      );
      expect(
        container.querySelector('[data-roster-seat-card="s1"] .syn-grid-flag')?.textContent,
      ).toBe("34% преостало");
      expect(
        container.querySelector('[data-roster-seat-card="s2"] .syn-grid-flag')?.textContent,
      ).toBe("Исцрпљено");
      expect(
        container.querySelector('[data-roster-tab="review"] .syn-roster-fit-badge')?.textContent,
      ).toBe("1 слот блокиран");

      // Expand to 12/12 connected providers
      act(() => {
        useCockpitStore.setState({ providers: [...sixProviders, ...makeSix("b-")] });
      });
      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("12/12");
      expect(container.querySelector("[data-grid-exhausted]")?.textContent).toBe("2");
      expect(container.querySelector("[data-grid-refresh-failed]")?.textContent).toBe("2");

      await act(async () => setLanguage("en"));
      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("12/12");
      expect(container.querySelector("[data-grid-exhausted]")?.textContent).toBe("2");
      expect(container.querySelector("[data-grid-refresh-failed]")?.textContent).toBe("2");
    } finally {
      vi.useRealTimers();
    }
  });
});
