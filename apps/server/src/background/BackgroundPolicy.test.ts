import { assert, describe, it } from "@effect/vitest";
import type { BackgroundScope } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundPolicy from "./BackgroundPolicy.ts";

const vcsStatus: BackgroundScope = { type: "vcs-status", cwd: "/repo" };
const providerStatus: BackgroundScope = { type: "provider-status" };
const pullRequestDiscovery: BackgroundScope = { type: "pull-request-discovery" };

const layerFor = (profile: "balanced" | "performance" = "balanced") =>
  BackgroundPolicy.layer.pipe(
    Layer.provide(ServerSettings.layerTest({ backgroundActivity: { profile } })),
  );

const demand = Effect.fn("BackgroundPolicyTest.demand")(function* () {
  const policy = yield* BackgroundPolicy.BackgroundPolicy;
  return {
    vcs: yield* policy.shouldRunScopeWork(vcsStatus),
    provider: yield* policy.shouldRunScopeWork(providerStatus),
    pullRequests: yield* policy.shouldRunScopeWork(pullRequestDiscovery),
  };
});

const none = { vcs: false, provider: false, pullRequests: false };

describe("BackgroundPolicy", () => {
  it.effect("runs nothing headless and only subscription-scoped work for a visible window", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      assert.deepStrictEqual(yield* demand(), none);

      const window = { connection: Symbol("connection"), windowId: "window-1" };
      const scope = yield* Scope.make();
      yield* policy.retainWindow(window, true).pipe(Scope.provide(scope));
      // A foreground tab must not fire provider usage requests or pull request sweeps.
      assert.deepStrictEqual(yield* demand(), { ...none, vcs: true });

      yield* policy.markWindowVisibility(window, false);
      assert.deepStrictEqual(yield* demand(), none);

      yield* policy.markWindowVisibility(window, true);
      assert.deepStrictEqual(yield* demand(), { ...none, vcs: true });

      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(yield* demand(), none);
    }).pipe(Effect.provide(layerFor())),
  );

  it.effect("tracks visibility per connection and window", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      const connection = Symbol("connection");
      const hidden = { connection, windowId: "window-a" };
      const visible = { connection: Symbol("other"), windowId: "window-a" };
      const hiddenScope = yield* Scope.make();
      yield* policy.retainWindow(hidden, false).pipe(Scope.provide(hiddenScope));
      const visibleScope = yield* Scope.make();
      yield* policy.retainWindow(visible, true).pipe(Scope.provide(visibleScope));
      assert.isTrue(yield* policy.shouldRunScopeWork(vcsStatus));

      // Another connection reusing the window id is a different window.
      yield* policy.markWindowVisibility(visible, false);
      yield* policy.markWindowVisibility({ connection, windowId: "window-b" }, true);
      assert.isFalse(yield* policy.shouldRunScopeWork(vcsStatus));

      yield* policy.markWindowVisibility(hidden, true);
      yield* Scope.close(visibleScope, Exit.void);
      assert.isTrue(yield* policy.shouldRunScopeWork(vcsStatus));

      yield* Scope.close(hiddenScope, Exit.void);
      assert.isFalse(yield* policy.shouldRunScopeWork(vcsStatus));
    }).pipe(Effect.provide(layerFor())),
  );

  it.effect("runs every scope for any connected window under the performance profile", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      // Headless still runs nothing: the profile opts in to polling for a Cockpit, not without one.
      assert.deepStrictEqual(yield* demand(), none);

      const scope = yield* Scope.make();
      yield* policy
        .retainWindow({ connection: Symbol("connection"), windowId: undefined }, false)
        .pipe(Scope.provide(scope));
      assert.deepStrictEqual(yield* demand(), { vcs: true, provider: true, pullRequests: true });

      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(yield* demand(), none);
    }).pipe(Effect.provide(layerFor("performance"))),
  );
});
