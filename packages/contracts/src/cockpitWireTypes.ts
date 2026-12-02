/**
 * Zero-dependency, type-only JSON wire contracts for `apps/cockpit`.
 * Mirrors `apps/server` JSON-encoded RPC/HTTP codecs with ISO timestamps and zero imports.
 *
 * The `Wire*` shapes are generated into `./cockpitWireTypes.gen.ts` from the contract schemas
 * (run `vp run generate:cockpit-wire-types`). This file adds the generic RPC framing by hand.
 */
export type * from "./cockpitWireTypes.gen.ts";

export type RpcRequestId = string | number;
export type RpcHeaderTuple = readonly [string, string];

export interface RpcRequestFrame<TPayload = unknown, TTag extends string = string> {
  readonly _tag: "Request";
  readonly id: RpcRequestId;
  readonly tag: TTag;
  readonly payload: TPayload;
  readonly headers: ReadonlyArray<RpcHeaderTuple>;
  readonly isNotification?: true;
  readonly discard?: true;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly sampled?: boolean;
}

export interface RpcAckFrame {
  readonly _tag: "Ack";
  readonly requestId: RpcRequestId;
}

export interface RpcInterruptFrame {
  readonly _tag: "Interrupt";
  readonly requestId: RpcRequestId;
}

export interface RpcPingFrame {
  readonly _tag: "Ping";
}

export interface RpcEofFrame {
  readonly _tag: "Eof";
}

export type RpcClientFrame<TPayload = unknown, TTag extends string = string> =
  | RpcRequestFrame<TPayload, TTag>
  | RpcAckFrame
  | RpcInterruptFrame
  | RpcPingFrame
  | RpcEofFrame;

export interface RpcChunkFrame<TValue = unknown> {
  readonly _tag: "Chunk";
  readonly requestId: RpcRequestId;
  readonly values: ReadonlyArray<TValue>;
}

export interface RpcCauseFail<TError = unknown> {
  readonly _tag: "Fail";
  readonly error: TError;
}

export interface RpcCauseDie {
  readonly _tag: "Die";
  readonly defect: unknown;
}

export interface RpcCauseInterrupt {
  readonly _tag: "Interrupt";
  readonly fiberId?: number | null;
}

export type RpcCauseReason<TError = unknown> =
  | RpcCauseFail<TError>
  | RpcCauseDie
  | RpcCauseInterrupt;

export interface RpcExitSuccess<TValue = unknown> {
  readonly _tag: "Success";
  readonly value?: TValue;
}

export interface RpcExitFailure<TError = unknown> {
  readonly _tag: "Failure";
  readonly cause: ReadonlyArray<RpcCauseReason<TError>>;
}

export type RpcExit<TValue = unknown, TError = unknown> =
  | RpcExitSuccess<TValue>
  | RpcExitFailure<TError>;

export interface RpcExitFrame<TValue = unknown, TError = unknown> {
  readonly _tag: "Exit";
  readonly requestId: RpcRequestId;
  readonly exit: RpcExit<TValue, TError>;
}

export interface RpcPongFrame {
  readonly _tag: "Pong";
}

export interface RpcDefectFrame {
  readonly _tag: "Defect";
  readonly defect: unknown;
}

export type RpcServerFrame<TValue = unknown, TError = unknown> =
  | RpcChunkFrame<TValue>
  | RpcExitFrame<TValue, TError>
  | RpcPongFrame
  | RpcDefectFrame;

/** JSON RPC wire messages arrive as either one envelope or an array batch. */
export type RpcWireServerMessage<TValue = unknown, TError = unknown> =
  | RpcServerFrame<TValue, TError>
  | ReadonlyArray<RpcServerFrame<TValue, TError>>;

export interface WireRpcTaggedError {
  readonly _tag: string;
  readonly message?: string;
  readonly [key: string]: unknown;
}
