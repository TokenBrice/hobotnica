import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";

import { createHyprlandFocusGuard, triggerHyprlandFocus } from "./HyprlandFocus.ts";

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
