import type { ServerSettingsError } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import * as ProviderHost from "./ProviderHost.ts";

export interface ProviderSnapshotSettings<Settings> {
  readonly provider: Settings;
}

export function haveProviderSnapshotSettingsChanged<Settings>(
  previous: ProviderSnapshotSettings<Settings>,
  next: ProviderSnapshotSettings<Settings>,
): boolean {
  return !Equal.equals(previous, next);
}

export const makeProviderSnapshotSettingsSource = Effect.fn(
  "snapshotSettings.makeProviderSnapshotSettingsSource",
)(function* <Settings>(provider: Settings): Effect.fn.Return<
  {
    readonly getSettings: Effect.Effect<ProviderSnapshotSettings<Settings>, ServerSettingsError>;
    readonly streamSettings: Stream.Stream<ProviderSnapshotSettings<Settings>>;
  },
  never,
  ProviderHost.ProviderHost
> {
  const { settings } = yield* ProviderHost.ProviderHost;
  const snapshotSettings: ProviderSnapshotSettings<Settings> = { provider };
  return {
    getSettings: settings.get.pipe(Effect.as(snapshotSettings)),
    // Any server settings change must still emit: managed providers use it to recheck a failed sign-in.
    streamSettings: settings.changes.pipe(Stream.map(() => snapshotSettings)),
  };
});
