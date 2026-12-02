---
name: wire-contract-change
description: Procedure for changing a server to cockpit wire contract in Hobotnica, such as an RPC, its payload schema or a projection shape, so contracts, cockpit wire types, golden fixtures, mounted RPC tests, client scopes, wire budgets and cockpit consumers stay aligned. Use when editing packages/contracts schemas or adding, renaming or removing a WS RPC.
---

# Change a wire contract

Wire changes start in `packages/contracts` so the server and cockpit stay aligned. Work through the steps in order; each one has a test that fails if you skip it.

1. **Schema.** Change the Effect schema or RPC in [packages/contracts/src](../../../packages/contracts/src/) (for example [orchestrationV2.ts](../../../packages/contracts/src/orchestrationV2.ts) or the `WsRpcGroup` in [rpc.ts](../../../packages/contracts/src/rpc.ts)), then the server handler in [ws.ts](../../../apps/server/src/ws.ts).
2. **Cockpit wire types.** For a new shape, add a `Wire*` alias to [cockpitWireTypes.source.ts](../../../packages/contracts/scripts/cockpitWireTypes.source.ts) (`JsonEmitted<typeof Schema>` for what the server sends, `JsonEncoded<typeof Schema>` for what the cockpit sends). Then regenerate [cockpitWireTypes.gen.ts](../../../packages/contracts/src/cockpitWireTypes.gen.ts) instead of editing it, and commit the result:

   ```sh
   vp run generate:cockpit-wire-types
   ```

   The generated file has zero imports and zero runtime code; [cockpitWireTypes.ts](../../../packages/contracts/src/cockpitWireTypes.ts) only re-exports it and adds the generic RPC framing. `vp run check:cockpit-wire-types` (run by CI and `check:changed`) fails while it is stale, and [cockpitWireTypes.test.ts](../../../packages/contracts/src/cockpitWireTypes.test.ts) checks both files and the golden fixture.

3. **Golden fixture.** Update the builders in [cockpitWireFixtures.test.ts](../../../packages/contracts/src/cockpitWireFixtures.test.ts), then regenerate [orchestrationV2.golden.json](../../../packages/contracts/src/__fixtures__/orchestrationV2.golden.json) instead of editing it by hand:

   ```sh
   UPDATE_GOLDEN=1 vp test run packages/contracts/src/cockpitWireFixtures.test.ts
   vp test run packages/contracts/src/cockpitWireFixtures.test.ts packages/contracts/src/cockpitWireTypes.test.ts
   ```

   Review the fixture diff: every change in it must be intended.

4. **Mounted RPCs.** When adding, renaming or removing an RPC, update `EXPECTED_MOUNTED_WS_RPC_TAGS` and the tag count assertion in [ws.mountedRpcs.test.ts](../../../apps/server/src/ws.mountedRpcs.test.ts), and `RPC_AGGREGATES` in [RpcInstrumentation.ts](../../../apps/server/src/observability/RpcInstrumentation.ts). Derive the count from the test output; do not copy it from docs or memory.
5. **Client scopes.** If the RPC writes, kills processes or touches source control, add it to `CLIENT_GUARDED_RPC_SCOPES` in [clientRpcPermissions.ts](../../../packages/contracts/src/clientRpcPermissions.ts). The server still authorizes every request.
6. **Wire budgets.** For projection, history paging, shell sync or thread state changes, follow [Wire and payload budgets](../../../docs/internals/16_performance-regressions.md#wire-and-payload-budgets) and run its integration test.
7. **Cockpit consumers.** Update the callers under [apps/cockpit/src/state](../../../apps/cockpit/src/state/) and the transport in [apps/cockpit/src/wire](../../../apps/cockpit/src/wire/). Import contracts as types only; the cockpit has zero Effect runtime.

## Verify

```sh
vp run check:cockpit-wire-types
vp test run packages/contracts/src/cockpitWireFixtures.test.ts packages/contracts/src/cockpitWireTypes.test.ts apps/server/src/ws.mountedRpcs.test.ts
vp test run apps/server/integration/transferBudgetV2.integration.test.ts
vp run check:changed
vp run build && TMPDIR=/tmp vp run smoke:artifact
```

Run the budget test for step 6 changes and the build smoke when cockpit code changed.
