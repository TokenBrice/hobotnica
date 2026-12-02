import type { BackgroundScope } from "@hobotnica/contracts";
import { resolveServerBackgroundActivitySettings } from "@hobotnica/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import * as ServerSettings from "../serverSettings.ts";

/** One Cockpit window on one WebSocket connection. */
export interface CockpitWindowKey {
  readonly connection: symbol;
  readonly windowId: string | undefined;
}

interface CockpitWindowPresence extends CockpitWindowKey {
  readonly visible: boolean;
}

/**
 * Gates recurring background pollers per scope; a visible Cockpit window alone satisfies only
 * subscription-scoped VCS work. The rules are owned by docs/internals/16_performance-regressions.md.
 */
export class BackgroundPolicy extends Context.Service<
  BackgroundPolicy,
  {
    /** Counts a Cockpit window as UI presence until the calling scope closes. */
    readonly retainWindow: (
      window: CockpitWindowKey,
      visible: boolean,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly markWindowVisibility: (
      window: CockpitWindowKey,
      visible: boolean,
    ) => Effect.Effect<void>;
    readonly shouldRunScopeWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
  }
>()("hobotnica/background/BackgroundPolicy") {}

function isSubscriptionScope(scope: BackgroundScope): boolean {
  return scope.type === "vcs-status" || scope.type === "git-refs";
}

const sameWindow = (left: CockpitWindowKey, right: CockpitWindowKey) =>
  left.connection === right.connection && left.windowId === right.windowId;

/** @public */
export const make = Effect.fn("background.policy.make")(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const windowsRef = yield* Ref.make<ReadonlyMap<number, CockpitWindowPresence>>(new Map());
  let nextWindowId = 0;

  const performanceProfile = serverSettings.getSettings.pipe(
    Effect.map((settings) => resolveServerBackgroundActivitySettings(settings).profile),
    Effect.map((profile) => profile === "performance"),
    Effect.orElseSucceed(() => false),
  );

  const retainWindow: BackgroundPolicy["Service"]["retainWindow"] = (window, visible) =>
    Effect.acquireRelease(
      Effect.sync(() => nextWindowId++).pipe(
        Effect.tap((id) =>
          Ref.update(windowsRef, (windows) =>
            new Map(windows).set(id, {
              connection: window.connection,
              windowId: window.windowId,
              visible,
            }),
          ),
        ),
      ),
      (id) =>
        Ref.update(windowsRef, (windows) => {
          const next = new Map(windows);
          next.delete(id);
          return next;
        }),
    ).pipe(Effect.asVoid);

  const markWindowVisibility: BackgroundPolicy["Service"]["markWindowVisibility"] = (
    window,
    visible,
  ) =>
    Ref.update(windowsRef, (windows) => {
      const next = new Map(windows);
      for (const [id, current] of next) {
        if (sameWindow(current, window)) next.set(id, { ...current, visible });
      }
      return next;
    });

  const shouldRunScopeWork: BackgroundPolicy["Service"]["shouldRunScopeWork"] = Effect.fn(
    "BackgroundPolicy.shouldRunScopeWork",
  )(function* (scope) {
    const [windows, performance] = yield* Effect.all([Ref.get(windowsRef), performanceProfile]);
    const present = [...windows.values()].some((window) => performance || window.visible);
    return present && (performance || isSubscriptionScope(scope));
  });

  return BackgroundPolicy.of({ retainWindow, markWindowVisibility, shouldRunScopeWork });
});

export const layer = Layer.effect(BackgroundPolicy, make());
