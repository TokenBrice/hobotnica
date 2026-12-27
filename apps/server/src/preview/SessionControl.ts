import { PreviewAutomationControlReason } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class BrowserControlInterrupted extends Schema.TaggedError<BrowserControlInterrupted>()(
  "BrowserControlInterrupted",
  {
    message: Schema.String.pipe(
      Schema.withConstructorDefault(
        Effect.succeed("Browser control changed. Refresh the snapshot before trying again."),
      ),
    ),
    reason: PreviewAutomationControlReason.pipe(
      Schema.withConstructorDefault(Effect.succeed("interrupted" as const)),
    ),
  },
) {}

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    () => undefined,
  );

/** Runs one agent action at a time on a tab, and only for the agent that owns it. */
export class SessionControl {
  readonly agentId: string | null;
  private readonly onGenerationChange: () => void;
  private readonly around: <A>(run: () => Promise<A>, agent: boolean) => Promise<A>;
  private tail: Promise<unknown> = Promise.resolve();
  private pending: Promise<void> = Promise.resolve();
  private epoch = 0;
  private closed = false;

  constructor(
    agentId: string | null,
    onGenerationChange: () => void = () => {},
    around: <A>(run: () => Promise<A>, agent: boolean) => Promise<A> = (run) => run(),
  ) {
    this.agentId = agentId;
    this.onGenerationChange = onGenerationChange;
    this.around = around;
  }

  /** Changes when the tab closes, so work that spans an await can tell. */
  get generation() {
    return this.epoch;
  }

  /** An action can respond before its navigation commits, while later actions still wait. */
  track(work: Promise<unknown>) {
    this.pending = Promise.all([this.pending, settle(work)]).then(() => undefined);
  }

  private runWhenReady<A>(run: () => Promise<A>, agent: boolean, deadlineMs?: number) {
    this.assertOpen();
    return this.around(async () => {
      this.assertOpen();
      if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
        throw new DOMException(
          "This browser request expired before it could start.",
          "TimeoutError",
        );
      }
      return run();
    }, agent);
  }

  private enqueue<A>(run: () => Promise<A>, agent: boolean, deadlineMs?: number): Promise<A> {
    const result = this.tail.then(() => this.runWhenReady(run, agent, deadlineMs));
    this.tail = result.then(
      () => this.pending,
      () => this.pending,
    );
    return result;
  }

  private assertOpen() {
    if (this.closed)
      throw new BrowserControlInterrupted({
        message: "This browser tab is closed.",
        reason: "closed",
      });
  }

  agentMayAct(agentId: string) {
    return this.agentId === null || this.agentId === agentId;
  }

  async agent<A>(agentId: string, run: () => Promise<A>, deadlineMs?: number): Promise<A> {
    if (!this.agentMayAct(agentId))
      throw new BrowserControlInterrupted({
        message: "This tab belongs to another agent.",
        reason: "agentMismatch",
      });
    this.assertOpen();
    return this.enqueue(run, true, deadlineMs);
  }

  /** Queues the server's own work, such as a viewport change, whichever agent owns the tab. */
  async system<A>(run: () => Promise<A>): Promise<A> {
    this.assertOpen();
    return this.enqueue(run, false);
  }

  /** Reads without queueing, so observing another agent's tab never delays its actions. */
  observe<A>(run: () => Promise<A>, deadlineMs?: number) {
    return this.runWhenReady(run, true, deadlineMs);
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      this.epoch++;
      this.onGenerationChange();
    }
    await this.tail;
  }
}
