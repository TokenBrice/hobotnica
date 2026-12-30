import type * as Duration from "effect/Duration";

export interface ProviderReplayGate {
  readonly beforeEmit: (label: string | undefined, signal?: AbortSignal) => Promise<void>;
  readonly waitForReached: (label: string) => Promise<boolean>;
  readonly hasReached: (label: string) => boolean;
  readonly release: (label: string) => boolean;
  readonly releaseAll: () => void;
  /** Aborts every current and future wait with `error`; the first failure wins. */
  readonly fail: (error: unknown) => void;
  /** Rejects as soon as `fail` is called; never resolves otherwise. */
  readonly waitForFailure: () => Promise<never>;
  /** Replay scenarios must advance TestClock by the recorded debounce after finish is armed. */
  readonly recordFinishArmed: (debounce: Duration.Input) => void;
  readonly finishArmedCount: () => number;
  readonly waitForFinishArmed: (seen: number) => Promise<Duration.Input>;
}

interface GateState {
  reached: boolean;
  released: boolean;
  readonly reachedPromise: Promise<void>;
  readonly resolveReached: () => void;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

export function makeProviderReplayGate(labels: ReadonlyArray<string>): ProviderReplayGate {
  const states = new Map<string, GateState>();
  for (const label of labels) {
    if (states.has(label)) {
      throw new Error(`Duplicate provider replay gate label ${label}.`);
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const { promise: reachedPromise, resolve: resolveReached } = Promise.withResolvers<void>();
    // `fail` may reject a gate nobody is holding at.
    promise.catch(() => {});
    states.set(label, {
      reached: false,
      released: false,
      reachedPromise,
      resolveReached,
      promise,
      resolve,
      reject,
    });
  }

  const finishArmed: Array<Duration.Input> = [];
  const finishArmedWaiters: Array<() => void> = [];
  const failure = Promise.withResolvers<never>();
  failure.promise.catch(() => {});
  let failed = false;
  let failureError: unknown = undefined;

  return {
    fail: (error) => {
      if (failed) return;
      failed = true;
      failureError = error;
      finishArmedWaiters.splice(0);
      failure.reject(error);
      for (const state of states.values()) state.reject(error);
    },
    waitForFailure: () => (failed ? Promise.reject(failureError) : failure.promise),
    recordFinishArmed: (debounce) => {
      finishArmed.push(debounce);
      for (const wake of finishArmedWaiters.splice(0)) wake();
    },
    finishArmedCount: () => finishArmed.length,
    waitForFinishArmed: (seen) => {
      if (failed) {
        return Promise.reject(failureError);
      }
      return Promise.race([
        failure.promise,
        new Promise<Duration.Input>((resolve) => {
          const check = () => {
            if (finishArmed.length > seen) resolve(finishArmed[finishArmed.length - 1]!);
            else finishArmedWaiters.push(check);
          };
          check();
        }),
      ]);
    },
    beforeEmit: (label, signal) => {
      if (failed) {
        return Promise.reject(failureError);
      }
      if (label === undefined) {
        return Promise.resolve();
      }
      const state = states.get(label);
      if (state === undefined) {
        return Promise.resolve();
      }
      state.reached = true;
      state.resolveReached();
      if (signal === undefined) {
        return state.promise;
      }
      if (signal.aborted) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const stopWaiting = () => resolve();
        signal.addEventListener("abort", stopWaiting, { once: true });
        void state.promise
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", stopWaiting));
      });
    },
    waitForReached: (label) => {
      const state = states.get(label);
      if (state === undefined) {
        const registered = [...states.keys()].join(", ") || "none";
        return Promise.reject(
          new Error(
            `Unregistered provider replay gate label ${label} (registered: ${registered}).`,
          ),
        );
      }
      if (failed) {
        return Promise.reject(failureError);
      }
      return Promise.race([failure.promise, state.reachedPromise.then(() => true)]);
    },
    hasReached: (label) => states.get(label)?.reached ?? false,
    release: (label) => {
      const state = states.get(label);
      if (state === undefined || state.released) {
        return false;
      }
      state.released = true;
      state.resolve();
      return true;
    },
    releaseAll: () => {
      for (const state of states.values()) {
        if (state.released) {
          continue;
        }
        state.released = true;
        state.resolve();
      }
    },
  };
}
