import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";

import * as HyprlandFocus from "./HyprlandFocus.ts";

describe("Hyprland focus on a custom loopback port", () => {
  it.effect.each(["legacy", "Lua"])(
    "matches app windows on the bound port using %s dispatch",
    (mode) =>
      Effect.gen(function* () {
        const useLua = mode === "Lua";
        const calls: Array<ReadonlyArray<string>> = [];
        const dispatched = yield* HyprlandFocus.triggerHyprlandFocus(
          (_file, args) => {
            calls.push(args);
          },
          HyprlandFocus.createHyprlandFocusGuard(),
          { useLua },
        ).pipe(
          Effect.provide(
            Layer.mock(HttpServer.HttpServer)({
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 4920),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        );

        expect(dispatched).toBe(true);
        expect(calls).toHaveLength(1);
        const selector = useLua
          ? calls[0]?.[1]?.match(/window = "([^"]+)"/)?.[1]?.replaceAll("\\\\", "\\")
          : calls[0]?.[2];
        expect(selector).toMatch(/^class:/);
        const matcher = new RegExp(selector!.slice("class:".length));
        for (const windowClass of [
          "hobotnica-desktop",
          "Hobotnica",
          "chrome-127.0.0.1__-Hobotnica",
          "chrome-127.0.0.1__4920-Hobotnica",
          "chrome-127.0.0.1:4920__-Hobotnica",
          "chromium-127.0.0.1:4920__4920-Hobotnica",
        ]) {
          expect(matcher.test(windowClass), windowClass).toBe(true);
        }
        for (const windowClass of [
          "chrome-127.0.0.1__3873-Hobotnica",
          "chrome-127.0.0.1:4321__-Hobotnica",
          "chrome-127.0.0.1__4920-Default",
          "chrome-127x0x0x1__4920-Hobotnica",
        ]) {
          expect(matcher.test(windowClass), windowClass).toBe(false);
        }
      }),
  );

  it.effect("only suppresses presence alerts for the current port or configured class", () =>
    Effect.gen(function* () {
      let active = "chrome-127.0.0.1__5833-Hobotnica";
      const focused = HyprlandFocus.isHobotnicaWindowFocused((_file, _args, _options, complete) =>
        complete?.(null, JSON.stringify({ class: active })),
      );
      expect(yield* focused).toBe(false);
      active = "chromium-127.0.0.1:3873__3873-Hobotnica";
      expect(yield* focused).toBe(true);
      active = "hobotnica-desktop";
      expect(
        yield* focused.pipe(
          Effect.provideService(HostProcess.Environment, {
            HOBOTNICA_HYPRLAND_WINDOW_CLASS: "prod-cockpit",
          }),
        ),
      ).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.mock(HttpServer.HttpServer)({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3873),
        }),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );

  it.effect("focuses only the configured class when it is also a default class", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      yield* HyprlandFocus.triggerHyprlandFocus(
        (_file, args) => {
          calls.push(args);
        },
        HyprlandFocus.createHyprlandFocusGuard(),
        { useLua: false },
      ).pipe(
        Effect.provide(
          Layer.mock(HttpServer.HttpServer)({
            address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 4920),
          }),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          HOBOTNICA_HYPRLAND_FOCUS: "1",
          HOBOTNICA_HYPRLAND_WINDOW_CLASS: "hobotnica-desktop",
        }),
      );
      expect(calls).toEqual([["dispatch", "focuswindow", "class:^(hobotnica-desktop)$"]]);
    }),
  );
});

it.effect("queries the active Hyprland window without dispatching focus", () =>
  Effect.gen(function* () {
    const active = yield* HyprlandFocus.readHyprlandActiveWindow(
      (file, args, options, complete) => {
        expect(file).toBe("hyprctl");
        expect(args).toEqual(["activewindow", "-j"]);
        expect(options.timeout).toBe(500);
        complete?.(null, '{"class":"hobotnica-desktop"}');
      },
    );
    expect(active).toBe("hobotnica-desktop");
    expect(
      yield* HyprlandFocus.readHyprlandActiveWindow((_file, _args, _options, complete) => {
        complete?.(new Error("hyprctl unavailable"));
      }),
    ).toBeNull();
    expect(
      yield* HyprlandFocus.readHyprlandActiveWindow((_file, _args, _options, complete) => {
        complete?.(null, "{}");
      }),
    ).toBeNull();
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);

it.effect(
  "validates Hyprland window classes strictly and dispatches Lua (>=0.57) or legacy (<0.57) hyprctl focus behind linux + HOBOTNICA_HYPRLAND_FOCUS=1",
  () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(HyprlandFocus.DEFAULT_HYPRLAND_WINDOW_CLASSES, [
        "hobotnica-desktop",
        "chrome-127.0.0.1__-Hobotnica",
      ]);
      assert.equal(
        HyprlandFocus.validateHyprlandWindowClass("hobotnica-desktop"),
        "hobotnica-desktop",
      );
      assert.equal(
        HyprlandFocus.validateHyprlandWindowClass("chrome-127.0.0.1__-Hobotnica"),
        "chrome-127.0.0.1__-Hobotnica",
      );
      assert.equal(
        HyprlandFocus.validateHyprlandWindowClass("chrome-127.0.0.1__-Default"),
        "chrome-127.0.0.1__-Default",
      );
      assert.equal(
        HyprlandFocus.validateHyprlandWindowClass("org.hobotnica.App:main@1"),
        "org.hobotnica.App:main@1",
      );
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass(""));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("   "));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("--help"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("-flag"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("chrome 127.0.0.1"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("chrome;rm -rf /"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("$(whoami)"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass('chrome"test'));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("chrome)test"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("chrome\\test"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("chrome\ntest"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("chrome\n"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("chrome\rtest"));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass('foo" }) os.execute("id") --'));
      assert.isNull(HyprlandFocus.validateHyprlandWindowClass("a".repeat(129)));

      // Version parser: >= 0.57 uses Lua dispatch; < 0.57 or unparseable stays legacy.
      assert.isTrue(
        HyprlandFocus.parseHyprlandUsesLuaDispatch(
          JSON.stringify({ version: "0.57.0", tag: "v0.57.0" }),
        ),
      );
      assert.isTrue(
        HyprlandFocus.parseHyprlandUsesLuaDispatch(
          JSON.stringify({ version: "0.57.2", tag: "v0.57.2" }),
        ),
      );
      assert.isTrue(
        HyprlandFocus.parseHyprlandUsesLuaDispatch(JSON.stringify({ version: "1.0.0" })),
      );
      assert.isTrue(HyprlandFocus.parseHyprlandUsesLuaDispatch(JSON.stringify({ tag: "v0.58.1" })));
      assert.isFalse(
        HyprlandFocus.parseHyprlandUsesLuaDispatch(
          JSON.stringify({ version: "0.56.9", tag: "v0.56.9" }),
        ),
      );
      assert.isFalse(
        HyprlandFocus.parseHyprlandUsesLuaDispatch(JSON.stringify({ version: "0.9.5" })),
      );
      assert.isFalse(
        HyprlandFocus.parseHyprlandUsesLuaDispatch(
          JSON.stringify({ buildHyprgraphics: "1.2.0", systemHyprcursor: "1.0.0" }),
        ),
      );
      assert.isTrue(
        HyprlandFocus.parseHyprlandUsesLuaDispatch("Hyprland 0.57.2 built from branch v0.57.2"),
      );
      assert.isFalse(
        HyprlandFocus.parseHyprlandUsesLuaDispatch("Hyprland 0.56.0 built from branch v0.56.0"),
      );
      assert.isFalse(HyprlandFocus.parseHyprlandUsesLuaDispatch(""));
      assert.isFalse(HyprlandFocus.parseHyprlandUsesLuaDispatch("not-a-version"));

      // Pure arg builder: Lua escapes dots as `\\.` inside double-quoted string; legacy escapes as `\.`.
      assert.deepStrictEqual(
        HyprlandFocus.buildHyprlandFocusArgs("chrome-127.0.0.1__-Hobotnica", true),
        [
          "dispatch",
          'hl.dsp.focus({ window = "class:^(chrome-127\\\\.0\\\\.0\\\\.1__-Hobotnica)$" })',
        ],
      );
      assert.deepStrictEqual(
        HyprlandFocus.buildHyprlandFocusArgs("chrome-127.0.0.1__-Hobotnica", false),
        ["dispatch", "focuswindow", "class:^(chrome-127\\.0\\.0\\.1__-Hobotnica)$"],
      );
      assert.deepStrictEqual(
        HyprlandFocus.buildHyprlandFocusArgs(HyprlandFocus.DEFAULT_HYPRLAND_WINDOW_CLASSES, true),
        [
          "dispatch",
          'hl.dsp.focus({ window = "class:^(hobotnica-desktop|chrome-127\\\\.0\\\\.0\\\\.1__-Hobotnica)$" })',
        ],
      );
      assert.deepStrictEqual(
        HyprlandFocus.buildHyprlandFocusArgs(HyprlandFocus.DEFAULT_HYPRLAND_WINDOW_CLASSES, false),
        [
          "dispatch",
          "focuswindow",
          "class:^(hobotnica-desktop|chrome-127\\.0\\.0\\.1__-Hobotnica)$",
        ],
      );

      const calls: Array<{
        readonly file: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly timeout: number; readonly windowsHide: boolean };
      }> = [];
      const makeMockExec =
        (versionStdout: string): HyprlandFocus.HyprlandExecFile =>
        (file, args, options, onComplete) => {
          calls.push({ file, args, options });
          if (args[0] === "version") {
            onComplete?.(null, versionStdout);
          } else {
            onComplete?.(null, "ok");
          }
        };

      const luaExec = makeMockExec(JSON.stringify({ version: "0.57.2", tag: "v0.57.2" }));
      const guard = HyprlandFocus.createHyprlandFocusGuard();

      // Unset opt-in flag -> no-op
      assert.isFalse(
        yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {}),
        ),
      );
      // Non-"1" flag -> no-op
      assert.isFalse(
        yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "true" }),
        ),
      );
      // Non-linux platform -> no-op
      assert.isFalse(
        yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      // Invalid / injection window classes -> rejected no-op
      for (const badClass of ["bad;class", 'chrome")', "chrome\\evil", "chrome\nevil"]) {
        assert.isFalse(
          yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, {
              HOBOTNICA_HYPRLAND_FOCUS: "1",
              HOBOTNICA_HYPRLAND_WINDOW_CLASS: badClass,
            }),
          ),
        );
      }
      assert.equal(calls.length, 0);

      // Opt-in enabled on linux with Hyprland 0.57.2 -> probes version -j once, caches Lua mode, dispatches Lua focus.
      assert.isTrue(
        yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      assert.equal(guard.useLuaDispatch, true);
      assert.deepStrictEqual(calls[0], {
        file: "hyprctl",
        args: ["version", "-j"],
        options: { timeout: 1_500, windowsHide: true },
      });
      assert.deepStrictEqual(calls[1], {
        file: "hyprctl",
        args: [
          "dispatch",
          'hl.dsp.focus({ window = "class:^(hobotnica-desktop|chrome-127\\\\.0\\\\.0\\\\.1__-Hobotnica)$" })',
        ],
        options: { timeout: 1_500, windowsHide: true },
      });

      // Rapid back-to-back burst within 500ms debounce window is dropped cleanly.
      assert.isFalse(
        yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      yield* TestClock.adjust(250);
      assert.isFalse(
        yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      assert.equal(calls.length, 2);

      // After 500ms debounce elapses -> skips cached version probe and dispatches custom valid class in Lua mode.
      yield* TestClock.adjust(250);
      assert.isTrue(
        yield* HyprlandFocus.triggerHyprlandFocus(luaExec, guard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            HOBOTNICA_HYPRLAND_FOCUS: "1",
            HOBOTNICA_HYPRLAND_WINDOW_CLASS: "Hobotnica",
          }),
        ),
      );
      assert.equal(calls.length, 3);
      assert.deepStrictEqual(calls[2], {
        file: "hyprctl",
        args: ["dispatch", 'hl.dsp.focus({ window = "class:^(Hobotnica)$" })'],
        options: { timeout: 1_500, windowsHide: true },
      });

      // Legacy Hyprland < 0.57 -> probes once, caches false, dispatches focuswindow with regex-escaped class.
      const legacyGuard = HyprlandFocus.createHyprlandFocusGuard();
      const legacyExec = makeMockExec(JSON.stringify({ version: "0.56.2", tag: "v0.56.2" }));
      assert.isTrue(
        yield* HyprlandFocus.triggerHyprlandFocus(legacyExec, legacyGuard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      assert.equal(legacyGuard.useLuaDispatch, false);
      assert.deepStrictEqual(calls[3], {
        file: "hyprctl",
        args: ["version", "-j"],
        options: { timeout: 1_500, windowsHide: true },
      });
      assert.deepStrictEqual(calls[4], {
        file: "hyprctl",
        args: [
          "dispatch",
          "focuswindow",
          "class:^(hobotnica-desktop|chrome-127\\.0\\.0\\.1__-Hobotnica)$",
        ],
        options: { timeout: 1_500, windowsHide: true },
      });

      // Single in-flight guard blocks concurrent spawns even after >500ms until completion callback runs.
      let finishInFlight: (() => void) | undefined;
      let asyncCount = 0;
      const asyncSpyExec: HyprlandFocus.HyprlandExecFile = (_file, _args, _options, onComplete) => {
        asyncCount += 1;
        finishInFlight = () => onComplete?.(null, "ok");
      };
      const inFlightGuard = HyprlandFocus.createHyprlandFocusGuard({ useLuaDispatch: true });
      assert.isTrue(
        yield* HyprlandFocus.triggerHyprlandFocus(asyncSpyExec, inFlightGuard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      assert.equal(asyncCount, 1);
      yield* TestClock.adjust(600);
      assert.isFalse(
        yield* HyprlandFocus.triggerHyprlandFocus(asyncSpyExec, inFlightGuard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      assert.equal(asyncCount, 1);
      finishInFlight?.();
      assert.isTrue(
        yield* HyprlandFocus.triggerHyprlandFocus(asyncSpyExec, inFlightGuard).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOBOTNICA_HYPRLAND_FOCUS: "1" }),
        ),
      );
      assert.equal(asyncCount, 2);
    }),
);
