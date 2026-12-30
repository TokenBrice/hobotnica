---
name: add-provider
description: Checklist for adding a first-party provider driver to Hobotnica, covering the provider package, server registration, settings and secrets, cockpit identity, bridge theming, docs and tests. Use when adding or renaming a built-in provider driver.
---

# Add a provider

Read [03_providers.md](../../../docs/internals/03_providers.md) first. It owns the integration shape, honest capabilities, process boundaries and cross-provider traps; this skill only lists where a new driver has to be wired in.

The Grok and DeepSeek commits are the reference implementations. Inspect them with `git show --stat <sha>`:

- Grok: `8c31e6fb` (package, server, cockpit, docs in one commit)
- DeepSeek: `6cf22bec` (package and server), `2e3041b0` (cockpit and bridge)

Use `<id>` for the driver kind (for example `grok`).

## Package

- [ ] Create `packages/provider-<id>/` following [provider-grok](../../../packages/provider-grok/) or [provider-deepseek](../../../packages/provider-deepseek/): `package.json`, `tsconfig.json`, `src/client.ts`, `src/server.ts`, `src/settings.ts` and `src/server/` (driver, adapter, status, tests).
- [ ] Add `@hobotnica/provider-<id>` to [apps/server/package.json](../../../apps/server/package.json), run `vp i`, and commit the `pnpm-lock.yaml` change. (`knip:check:production` in root [package.json](../../../package.json) already covers every workspace automatically.)

## Contracts and server

- [ ] Opt-in drivers join `DEFAULT_DISABLED_PROVIDER_DRIVERS` in [settings.ts](../../../packages/contracts/src/settings.ts), with a case in [settings.test.ts](../../../packages/contracts/src/settings.test.ts).
- [ ] Add the default model and display name (`DEFAULT_MODEL_BY_PROVIDER`, `PROVIDER_DISPLAY_NAMES`) in [model.ts](../../../packages/contracts/src/model.ts).
- [ ] Register the provider client's secret fields in [settingsSecrets.ts](../../../apps/server/src/settingsSecrets.ts).
- [ ] Add the driver and its env type to `BUILT_IN_DRIVERS` in [builtInDrivers.ts](../../../apps/server/src/provider/builtInDrivers.ts).
- [ ] Add the kind to `BUILT_IN_DRIVER_ORDER` in [providerStatusCache.ts](../../../apps/server/src/provider/providerStatusCache.ts).
- [ ] If the server owns the model list, add `providers.<id>` to [model-manifest.json](../../../apps/server/src/provider/model-manifest.json).
- [ ] Add the provider's env prefixes to [providerEnv.ts](../../../packages/shared/src/testing/providerEnv.ts) so tests never inherit host credentials.

## Cockpit

- [ ] Icon, `resolveProviderIconKey` mapping, and `ProviderIcon` switch case in [ProviderIcons.tsx](../../../apps/cockpit/src/components/ProviderIcons.tsx) (no `data:image/` URLs).
- [ ] Provider color token `--provider-<id>` in [tokens.css](../../../apps/cockpit/src/styles/tokens.css).
- [ ] Canonical key, color, login command and driver aliases in [providerOptions.ts](../../../apps/cockpit/src/state/providerOptions.ts).
- [ ] Settings card in `CANONICAL_SETTINGS_PROVIDERS` in [settings/shared.tsx](../../../apps/cockpit/src/components/settings/shared.tsx).
- [ ] Serbian entries under [i18n/sr](../../../apps/cockpit/src/i18n/sr/) for new card copy.
- [ ] Rail position in `CANONICAL_RAIL_ORDER` in [ModelPickerPopover.tsx](../../../apps/cockpit/src/components/ModelPickerPopover.tsx).

## Bridge

- [ ] Map `--provider-<id>` to a live theme color in [ThemeSyncService.ts](../../../apps/server/src/bridge/ThemeSyncService.ts).
- [ ] Only when the kind has aliases or a different ClaudeVille name, map it in `normalizeClaudeVilleProvider` in [claudeVilleProtocol.ts](../../../apps/server/src/bridge/claudeVilleProtocol.ts). Other kinds pass through unchanged.

## Docs

- [ ] Trust boundary, credentials and process isolation in [SECURITY.md](../../../SECURITY.md).
- [ ] Driver notes in [03_providers.md](../../../docs/internals/03_providers.md).
- [ ] User guide `docs/user/providers-<id>.md` (see [providers-grok.md](../../../docs/user/providers-grok.md)), indexed in [docs/user/README.md](../../../docs/user/README.md).
- [ ] Entry under **Unreleased** in [CHANGELOG.md](../../../CHANGELOG.md).

## Tests

Extend the sibling tests of every file above. At minimum:

- [ProviderInstanceRegistryHydration.test.ts](../../../apps/server/src/provider/ProviderInstanceRegistryHydration.test.ts)
- [serverSettings.test.ts](../../../apps/server/src/serverSettings.test.ts)
- [ThemeSyncService.test.ts](../../../apps/server/src/bridge/ThemeSyncService.test.ts) and [ClaudeVilleBridge.test.ts](../../../apps/server/src/bridge/ClaudeVilleBridge.test.ts)
- [ProviderIcons.test.tsx](../../../apps/cockpit/src/components/ProviderIcons.test.tsx), [SettingsModal.providers.test.tsx](../../../apps/cockpit/src/components/SettingsModal.providers.test.tsx), [ModelPickerPopover.test.tsx](../../../apps/cockpit/src/components/ModelPickerPopover.test.tsx) and [providerOptions.test.ts](../../../apps/cockpit/src/state/providerOptions.test.ts)

Register the driver, run [builtInDrivers.docs.test.ts](../../../apps/server/src/provider/builtInDrivers.docs.test.ts), and fix every failure it reports: add the driver to its `DRIVER_SURFACES` map, then supply the user guide, index entry, secret fields, icon, and theme color it checks.

## Verify

```sh
vp i
vp test run packages/provider-<id>
vp test run apps/server/src/provider/ProviderInstanceRegistryHydration.test.ts apps/server/src/serverSettings.test.ts packages/contracts/src/settings.test.ts apps/server/src/provider/builtInDrivers.docs.test.ts
vp run check:changed
vp run build && TMPDIR=/tmp vp run smoke:artifact
```

The last line is required because the change touches cockpit assets and CSS.
