import type { WireWsUnaryRpcMap, WireWsUnaryRpcTag } from "@hobotnica/contracts/cockpitWireTypes";
import type { StoreApi } from "zustand";

import type { fetchThreadHistory } from "../../wire/httpClient.ts";
import type { CockpitRpcClient } from "../../wire/rpcClient.ts";
import type { StorageLike } from "../localPersistence.ts";
import type {
  CockpitStoreState,
  ThreadSubagentsCache,
  UnaryRpc,
  UnaryRpcResponse,
} from "./types.ts";

export interface StoreRuntime {
  /** Bumped by sign-out and reset; async work captures it and drops its result on mismatch. */
  epoch: number;
  rpcClient: CockpitRpcClient | null;
}

/** What every store slice shares: state access, the epoch fence, and the RPC client. */
export interface StoreContext {
  readonly set: StoreApi<CockpitStoreState>["setState"];
  readonly get: () => CockpitStoreState;
  readonly storage: StorageLike | null | undefined;
  readonly runtime: StoreRuntime;
  /** The RPC client, created (but not connected) on first use. */
  readonly client: () => CockpitRpcClient;
  /** The RPC client only while its socket is connected. */
  readonly connectedClient: () => CockpitRpcClient | null;
  readonly call: <Tag extends WireWsUnaryRpcTag>(
    tag: Tag,
    payload: WireWsUnaryRpcMap[Tag]["payload"],
  ) => Promise<UnaryRpcResponse<Tag>>;
  readonly handleHttpAuthError: (error: unknown) => boolean;
  readonly reportError: (message: string) => void;
  readonly fetchThreadHistory: typeof fetchThreadHistory;
  readonly evictThreadSubagents: (
    cache: Readonly<Record<string, ThreadSubagentsCache>>,
    threadId: string,
  ) => Readonly<Record<string, ThreadSubagentsCache>>;
}

/** A store action that forwards its payload to `tag` unchanged. */
export function forward<Tag extends WireWsUnaryRpcTag>(
  ctx: Pick<StoreContext, "call">,
  tag: Tag,
): UnaryRpc<Tag> {
  return (payload) => ctx.call(tag, payload);
}
