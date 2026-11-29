import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";

import {
  createHyprlandFocusGuard,
  isHobotnicaWindowFocused,
  readHyprlandActiveWindow,
  triggerHyprlandFocus,
} from "./HyprlandFocus.ts";

describe("Hyprland focus on a custom loopback port", () => {
  it.effect.each(["legacy", "Lua"])(
    "matches app windows on the bound port using %s dispatch",
    (mode) =>
      Effect.gen(function* () {
        const useLua = mode === "Lua";
        const calls: Array<ReadonlyArray<string>> = [];
        const dispatched = yield* triggerHyprlandFocus(
          (_file, args) => {
            calls.push(args);
          },
          createHyprlandFocusGuard(),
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
      const focused = isHobotnicaWindowFocused((_file, _args, _options, complete) =>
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
      yield* triggerHyprlandFocus(
        (_file, args) => {
          calls.push(args);
        },
        createHyprlandFocusGuard(),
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
    const active = yield* readHyprlandActiveWindow((file, args, options, complete) => {
      expect(file).toBe("hyprctl");
      expect(args).toEqual(["activewindow", "-j"]);
      expect(options.timeout).toBe(500);
      complete?.(null, '{"class":"hobotnica-desktop"}');
    });
    expect(active).toBe("hobotnica-desktop");
    expect(
      yield* readHyprlandActiveWindow((_file, _args, _options, complete) => {
        complete?.(new Error("hyprctl unavailable"));
      }),
    ).toBeNull();
    expect(
      yield* readHyprlandActiveWindow((_file, _args, _options, complete) => {
        complete?.(null, "{}");
      }),
    ).toBeNull();
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);
