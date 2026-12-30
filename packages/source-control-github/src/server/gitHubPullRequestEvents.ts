import { normalizeHost } from "@hobotnica/source-control-core/server/pullRequestUtils";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as GitHubRest from "./GitHubRest.ts";
import { parseValidatedGitHubRepository } from "./gitHubJsonHelpers.ts";

/** Readers fetch the pull request on every event, so check suites' conclusions go unused. */
const EVENT_TYPES = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
];
const API_ORIGIN = "https://api.github.com";
/** Headers must arrive promptly so a stalled connection releases its subscription. */
const CONNECT_TIMEOUT = Duration.seconds(30);
/** GitHub sends a keep-alive at least every 15 seconds while a stream is idle. */
const SILENCE_LIMIT = Duration.seconds(45);
/** A connection open this long was healthy, however it ended. */
const HEALTHY_AFTER = Duration.minutes(2);
/** GitHub enables event streams per account, so a refusal holds for a while. */
const REFUSED_PAUSE = Duration.hours(1);
/** Another watch ending may free a slot under the per-account subscription limit. */
const LIMIT_PAUSE = Duration.minutes(10);
const MAX_FAILURES = 6;
const MAX_BACKOFF_MS = 60_000;
const PAUSED_UNTIL_CAPACITY = 512;

const Subscription = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  events_url: Schema.String,
});
const decodeSubscription = Schema.decodeUnknownOption(Schema.fromJsonString(Subscription));

const decodeStreamEnd = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.String })),
);

/**
 * How a connection ended. `renew` means the subscription expired or lost access, and `personal`
 * that the app's token was refused where the user's own may still read.
 */
type Ending =
  | { readonly _tag: "reconnect"; readonly retryAt?: number | undefined }
  | { readonly _tag: "renew" }
  | { readonly _tag: "personal" }
  | { readonly _tag: "stop" };

const endingOf = (data: string): Ending =>
  Option.match(decodeStreamEnd(data), {
    onNone: () => ({ _tag: "reconnect" }),
    onSome: ({ outcome }) =>
      outcome === "subscription_ended" ? { _tag: "renew" } : { _tag: "reconnect" },
  });

export interface PullRequestEventsInput {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

/**
 * Emits when a connection opens, so a reader catches up on what it missed, then once per change
 * GitHub reports. Ends quietly when GitHub refuses the subscription; the caller polls meanwhile.
 */
export const make = Effect.gen(function* () {
  const rest = yield* GitHubRest.GitHubRest;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  /** Keyed by host for account-wide refusals, and by pull request for one it cannot read. */
  const pausedUntil = new Map<string, number>();

  const recordPause = (key: string, until: number, now: number) =>
    Effect.sync(() => {
      for (const [existingKey, existingUntil] of pausedUntil) {
        if (existingUntil <= now) pausedUntil.delete(existingKey);
      }
      pausedUntil.delete(key);
      if (pausedUntil.size >= PAUSED_UNTIL_CAPACITY) {
        const oldest = pausedUntil.keys().next().value;
        if (oldest !== undefined) pausedUntil.delete(oldest);
      }
      pausedUntil.set(key, until);
    });

  const subscribe = Effect.fn("GitHubPullRequestEvents.subscribe")(function* (
    input: PullRequestEventsInput,
  ) {
    const parsedRepo = parseValidatedGitHubRepository(input.repository);
    if (parsedRepo === null) return Option.none();
    const resourceUrl = `https://${input.host}/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.name)}/pull/${input.number}`;
    const now = yield* Clock.currentTimeMillis;
    if (Math.max(pausedUntil.get(input.host) ?? 0, pausedUntil.get(resourceUrl) ?? 0) > now) {
      return Option.none();
    }
    const pause = (key: string, duration: Duration.Duration) =>
      recordPause(key, now + Duration.toMillis(duration), now);
    const response = yield* rest
      .rest({
        host: input.host,
        operation: "subscribePullRequestEvents",
        method: "POST",
        path: "event-subscriptions",
        body: { resource_url: resourceUrl, event_types: EVENT_TYPES },
      })
      .pipe(
        Effect.asSome,
        Effect.catchTags({
          GitHubApiNotFoundError: () =>
            pause(resourceUrl, REFUSED_PAUSE).pipe(Effect.as(Option.none())),
          GitHubApiResponseError: (error) =>
            (error.status === 403
              ? pause(input.host, REFUSED_PAUSE)
              : error.status === 422
                ? pause(input.host, LIMIT_PAUSE)
                : Effect.void
            ).pipe(Effect.as(Option.none())),
        }),
        Effect.catch((error) =>
          Effect.logDebug("pull request event subscription failed", { error }).pipe(
            Effect.as(Option.none()),
          ),
        ),
      );
    if (Option.isNone(response)) return Option.none();
    // The stream request carries the token, so its URL must stay on GitHub's API.
    return decodeSubscription(response.value.body).pipe(
      Option.filter(({ events_url }) => URL.parse(events_url)?.origin === API_ORIGIN),
    );
  });

  const unsubscribe = Effect.fn("GitHubPullRequestEvents.unsubscribe")(function* (
    host: string,
    id: string | number,
  ) {
    yield* rest
      .rest({
        host,
        operation: "unsubscribePullRequestEvents",
        method: "DELETE",
        path: `event-subscriptions/${encodeURIComponent(String(id))}`,
      })
      .pipe(Effect.ignore);
  });

  /** One SSE connection: "changed" when it opens and per event, and last, how it ended. */
  const connection = (
    host: string,
    eventsUrl: string,
    personal: boolean,
  ): Stream.Stream<"changed" | Ending> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const held = yield* rest.credential(host, { personal });
        const response = yield* httpClient
          .execute(
            HttpClientRequest.get(eventsUrl).pipe(
              HttpClientRequest.setHeaders({
                accept: "text/event-stream",
                "x-github-api-version": "2022-11-28",
                "user-agent": "hobotnica",
                authorization: `Bearer ${Redacted.value(held.token)}`,
              }),
            ),
          )
          .pipe(
            // Client spans would carry the subscription URL.
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.timeout(CONNECT_TIMEOUT),
          );
        if (response.status !== 200) {
          yield* Stream.toPull(response.stream).pipe(Effect.scoped, Effect.ignore);
          if (response.status === 403 || response.status === 404) {
            return Stream.succeed<Ending>({
              _tag: held.source === "app" ? "personal" : "stop",
            });
          }
          if (response.status === 401) {
            yield* (
              rest.invalidateCredential?.(host, Redacted.value(held.token)) ?? Effect.void
            ).pipe(Effect.ignore);
            return Stream.succeed<Ending>({ _tag: "reconnect" });
          }
          if (response.status === 429 || response.status === 503) {
            const now = yield* Clock.currentTimeMillis;
            const retryAt = SourceControlRateLimit.retryAtFromHeader(
              response.headers["retry-after"],
              now,
            );
            return Stream.succeed<Ending>({ _tag: "reconnect", retryAt });
          }
          return Stream.succeed<Ending>({ _tag: "reconnect" });
        }
        return response.stream.pipe(
          Stream.timeoutOrElse({ duration: SILENCE_LIMIT, orElse: () => Stream.fail("silent") }),
          Stream.decodeText,
          Stream.pipeThroughChannel(Sse.decode()),
          Stream.map((frame): "changed" | Ending =>
            frame.event === "github.stream.end" ? endingOf(frame.data) : "changed",
          ),
          Stream.prepend(["changed" as const]),
          // A close without GitHub's end frame is reconnected like one with it.
          Stream.concat(Stream.succeed<Ending>({ _tag: "reconnect" })),
          Stream.takeUntil((element) => element !== "changed"),
        );
      }),
    ).pipe(
      Stream.catchCause((cause) =>
        Stream.fromEffect(
          Effect.logDebug("pull request event stream failed", { cause }).pipe(
            Effect.as<Ending>({ _tag: "reconnect" }),
          ),
        ),
      ),
    );

  const backoffDelayMs = Effect.fn("GitHubPullRequestEvents.backoffDelay")(function* (
    failures: number,
  ) {
    const jitter = yield* Random.next;
    return Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** failures) * (0.5 + jitter / 2);
  });

  return (input: PullRequestEventsInput): Stream.Stream<void> => {
    const target = { ...input, host: normalizeHost(input.host) };
    if (target.host !== "github.com") return Stream.empty;

    /** Follows one subscription iteratively without recursive Stream.concat chains. */
    const follow = (
      session: { renew: boolean; failures: number; nextDelayMs: number | undefined },
      eventsUrl: string,
    ): Stream.Stream<void> =>
      Stream.suspend(() => {
        const state = {
          done: false,
          personal: false,
          failures: session.failures,
          nextDelayMs: undefined as number | undefined,
        };
        return Stream.unfold(undefined, () =>
          Effect.gen(function* () {
            if (state.done) return undefined;
            if (state.nextDelayMs !== undefined) {
              const delayMs = state.nextDelayMs;
              state.nextDelayMs = undefined;
              if (delayMs > 0) yield* Effect.sleep(Duration.millis(delayMs));
            }
            const openedAt = yield* Clock.currentTimeMillis;
            let ending: Ending = { _tag: "reconnect" };
            let changes = 0;
            const step: Stream.Stream<void> = connection(
              target.host,
              eventsUrl,
              state.personal,
            ).pipe(
              Stream.flatMap((element) => {
                if (element === "changed") {
                  changes += 1;
                  return Stream.succeed(undefined);
                }
                ending = element;
                return Stream.empty;
              }),
              Stream.ensuring(
                Effect.gen(function* () {
                  const closedAt = yield* Clock.currentTimeMillis;
                  // The first change is the opening; an event or a long life proves it worked.
                  const healthy =
                    changes > 1 || closedAt - openedAt >= Duration.toMillis(HEALTHY_AFTER);
                  const failures = healthy ? 0 : state.failures + 1;
                  switch (ending._tag) {
                    case "stop":
                      state.done = true;
                      return;
                    case "renew":
                      state.done = true;
                      session.failures = failures;
                      if (failures <= MAX_FAILURES) {
                        session.renew = true;
                        session.nextDelayMs = yield* backoffDelayMs(failures);
                      }
                      return;
                    case "personal":
                      if (state.personal) {
                        state.done = true;
                      } else {
                        state.personal = true;
                      }
                      return;
                    case "reconnect":
                      state.failures = failures;
                      if (failures > MAX_FAILURES) {
                        state.done = true;
                        return;
                      }
                      state.nextDelayMs =
                        ending.retryAt !== undefined
                          ? Math.max(0, ending.retryAt - closedAt)
                          : yield* backoffDelayMs(failures);
                      return;
                  }
                }),
              ),
            );
            return [step, undefined] as const;
          }),
        ).pipe(Stream.flatMap((step) => step));
      });

    /** One subscription, deleted once its stream has closed. */
    const subscription = (session: {
      renew: boolean;
      failures: number;
      nextDelayMs: number | undefined;
    }): Stream.Stream<void> =>
      Stream.unwrap(
        Effect.acquireRelease(subscribe(target), (held) =>
          Option.isSome(held) ? unsubscribe(target.host, held.value.id) : Effect.void,
        ).pipe(
          Effect.map(
            Option.match({
              onNone: () => Stream.empty,
              onSome: ({ events_url }) => follow(session, events_url),
            }),
          ),
        ),
      );

    const subscribed = (): Stream.Stream<void> =>
      Stream.suspend(() => {
        const session = {
          renew: true,
          failures: 0,
          nextDelayMs: undefined as number | undefined,
        };
        return Stream.unfold(undefined, () =>
          Effect.gen(function* () {
            if (!session.renew) return undefined;
            session.renew = false;
            if (session.nextDelayMs !== undefined) {
              const delayMs = session.nextDelayMs;
              session.nextDelayMs = undefined;
              if (delayMs > 0) yield* Effect.sleep(Duration.millis(delayMs));
            }
            return [subscription(session), undefined] as const;
          }),
        ).pipe(Stream.flatMap((step) => step));
      });

    // Event streams are a GitHub preview, so only the app sign-in, itself opt-in, uses them.
    return Stream.unwrap(
      rest.appCredential(target.host).pipe(
        Effect.map((app) => (Option.isSome(app) ? subscribed() : Stream.empty)),
        Effect.orElseSucceed(() => Stream.empty),
      ),
    );
  };
});
