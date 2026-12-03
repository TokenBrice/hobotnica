import type { WebSocketLike } from "../wire/rpcClient.ts";

export class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  readonly url: string;
  readonly sentFrames: Array<Record<string, unknown>> = [];
  readonly closeCalls: Array<{ readonly code?: number; readonly reason?: string }> = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url = "") {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as (event: unknown) => void);
  }

  removeEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.get(type)?.delete(listener as (event: unknown) => void);
  }

  send(data: string): void {
    this.sentFrames.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason, wasClean: code === 1000 });
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", undefined);
  }

  receiveJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  dropConnection(code = 1006, reason = "Dropped"): void {
    this.readyState = 3;
    this.emit("close", { code, reason, wasClean: false });
  }

  findRequests(
    tag: string,
  ): Array<{ readonly id: string; readonly payload: Record<string, unknown> }> {
    return this.sentFrames
      .filter((frame) => frame._tag === "Request" && frame.tag === tag)
      .map((frame) => ({
        id: String(frame.id),
        payload: (frame.payload ?? {}) as Record<string, unknown>,
      }));
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}
