import {
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import {
  type OrchestrationV2Notification,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
  type PullRequestWatchUntil,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ThreadLinkedPullRequest,
} from "@hobotnica/contracts";
import { combinePullRequestWatchWakes, type PullRequestWatchWake } from "./pullRequestWatch.ts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

export const threadPullRequestLinksEqual = Schema.toEquivalence(
  Schema.NullOr(ThreadLinkedPullRequest),
);

export function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

export function syncedPullRequestWatch(
  existing: ThreadPullRequestWatch | undefined,
  command: {
    readonly watch: ThreadPullRequestWatch | null;
    readonly checksPendingBefore?: boolean | undefined;
  },
): ThreadPullRequestWatch | undefined {
  if (command.watch === null) return undefined;
  // Only the agent sets `until`, so a read in flight keeps what the watch has now.
  const watch = withUntil(command.watch, existing?.until ?? "checks");
  // A push cleared the answer while this read was in flight, so its answer is the old head's.
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

export function withUntil(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil | undefined,
): ThreadPullRequestWatch {
  if (until === undefined || until === (watch.until ?? "checks")) return watch;
  if (until === "merged") return { ...watch, until };
  const { until: _checks, ...rest } = watch;
  return rest;
}

export const withoutChecksAnswer = ({
  checksPending: _answer,
  ...watch
}: ThreadPullRequestWatch): ThreadPullRequestWatch => watch;

export function legacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest,
  now: DateTime.Utc,
): ThreadPullRequestLink {
  const key = legacyThreadPullRequestKey(linked);
  const existing = threadPullRequestsOf(thread).find((link) =>
    threadPullRequestKeysEqual(link, key),
  );
  return withPullRequestWatch(
    {
      ...key,
      url: linked.url,
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
      ...(existing?.repositoryWebUrl !== undefined && {
        repositoryWebUrl: existing.repositoryWebUrl,
      }),
      ...(existing?.endedWatch && { endedWatch: existing.endedWatch }),
    },
    existing?.watch,
  );
}

export function pullRequestSnapshotEndsWatch(
  snapshot: ThreadPullRequestLink["snapshot"],
  watchStartedAt: ThreadPullRequestWatch["startedAt"],
): boolean {
  return (
    snapshot?.state === "merged" ||
    // A restarted watch can see a closed snapshot from before the PR reopened.
    (snapshot?.state === "closed" &&
      DateTime.isGreaterThanOrEqualTo(
        DateTime.makeUnsafe(snapshot.syncedAt),
        DateTime.makeUnsafe(watchStartedAt),
      ))
  );
}

type MonitorPullRequestStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["pullRequest"]
>;

export function monitorPullRequestStamps(
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<MonitorPullRequestStamp> {
  if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
  return [source.pullRequest, ...(source.otherPullRequests ?? [])];
}

function isStalePullRequestWatchStamp(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  stamp: MonitorPullRequestStamp,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  const link = threadPullRequestsOf(projection.thread).find(
    (candidate) =>
      candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, stamp),
  );
  if (link === undefined) return true;
  if (stamp.watchEnded === true) {
    // The final notice outlives its watch, but a replacement watch supersedes it.
    const latestWatch = link.watch ?? link.endedWatch;
    return latestWatch?.startedAt !== stamp.watchStartedAt;
  }
  if (link.watch === undefined) {
    // A watch the server ended with a final notice still owes the wakes it queued before it.
    const matchesEnding = (ending: MonitorPullRequestStamp) =>
      ending.watchEnded === true &&
      ending.watchStartedAt === stamp.watchStartedAt &&
      threadPullRequestKeysEqual(ending, stamp);
    const endedWithNotice =
      (incomingStamps?.some(matchesEnding) ?? false) ||
      projection.messages.some((message) =>
        monitorPullRequestStamps(message.notification?.source).some(matchesEnding),
      );
    return (
      !endedWithNotice ||
      link.endedWatch?.startedAt !== stamp.watchStartedAt ||
      pullRequestSnapshotEndsWatch(link.snapshot, stamp.watchStartedAt)
    );
  }
  return (
    link.watch.startedAt !== stamp.watchStartedAt ||
    (stamp.headSha !== null && link.watch.headSha !== stamp.headSha) ||
    pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt)
  );
}

const MAX_COALESCED_PR_WATCH_SECTIONS = 20;
const MAX_COALESCED_PR_WATCH_CHARS = 32_000;

export function isPullRequestWatchNotice(
  message: Pick<OrchestrationV2ConversationMessage, "creationSource" | "notification"> | undefined,
): boolean {
  return (
    message?.creationSource === "server" &&
    monitorPullRequestStamps(message.notification?.source).length > 0
  );
}

export function pullRequestWatchStampsOverlap(
  left: ReadonlyArray<MonitorPullRequestStamp>,
  right: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const keys = new Set(left.map(threadPullRequestKeyOf));
  return right.some((stamp) => keys.has(threadPullRequestKeyOf(stamp)));
}

export function currentMonitorPullRequestStamps(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  message: Pick<OrchestrationV2ConversationMessage, "notification"> | undefined,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): ReadonlyArray<MonitorPullRequestStamp> {
  return monitorPullRequestStamps(message?.notification?.source).filter(
    (stamp) => !isStalePullRequestWatchStamp(projection, stamp, incomingStamps),
  );
}

function stampsStillWatching(stamps: ReadonlyArray<MonitorPullRequestStamp>): boolean {
  const latestByPr = new Map<string, MonitorPullRequestStamp>();
  for (const stamp of stamps) latestByPr.set(threadPullRequestKeyOf(stamp), stamp);
  return [...latestByPr.values()].some((stamp) => stamp.watchEnded !== true);
}

export function isStalePullRequestWatchMessage(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  message: Pick<OrchestrationV2ConversationMessage, "notification"> | undefined,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  return (
    stamps.length > 0 &&
    stamps.every((stamp) => isStalePullRequestWatchStamp(projection, stamp, incomingStamps))
  );
}

export function isStalePullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  return isStalePullRequestWatchMessage(
    projection,
    projection.messages.find((message) => message.id === run.userMessageId),
    incomingStamps,
  );
}

/**
 * Rebuilds a wake covering several sections from the ones still current, or undefined when it
 * needs no change.
 */
export function currentPullRequestWatchWakeMessage(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  message: Pick<OrchestrationV2ConversationMessage, "text" | "notification"> | undefined,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): { readonly text: string; readonly notification: OrchestrationV2Notification } | undefined {
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  if (message === undefined || stamps.length < 2) return undefined;
  const current = stamps.filter(
    (stamp) => !isStalePullRequestWatchStamp(projection, stamp, incomingStamps),
  );
  const [first, ...rest] = current;
  if (first === undefined || rest.length === stamps.length - 1) return undefined;
  const sections = current.flatMap(({ section }) => (section === undefined ? [] : [section]));
  if (sections.length !== current.length) return undefined;
  const wake = combinePullRequestWatchWakes(
    sections.map(({ text, outcome, summary }) => ({
      text,
      notification: { source: { kind: "monitor" }, outcome, summary },
    })) as [PullRequestWatchWake, ...Array<PullRequestWatchWake>],
    {
      singlePullRequest: new Set(current.map(threadPullRequestKeyOf)).size === 1,
      stillWatching: stampsStillWatching(current),
    },
  );
  return {
    text: wake.text,
    notification: {
      ...wake.notification,
      source: {
        kind: "monitor",
        pullRequest: rest.length === 0 ? withoutSection(first) : first,
        ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
      },
    },
  };
}

/**
 * A queued wake covering several pull requests, rebuilt from the ones still current, or
 * undefined when it needs no change.
 */
export function currentPullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): OrchestrationV2ConversationMessage | undefined {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  const rebuilt = currentPullRequestWatchWakeMessage(projection, message, incomingStamps);
  return message === undefined || rebuilt === undefined ? undefined : { ...message, ...rebuilt };
}

type StampedPullRequestSection = MonitorPullRequestStamp & {
  readonly section: NonNullable<MonitorPullRequestStamp["section"]>;
};

function stampsWithSections(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "notification">,
): ReadonlyArray<StampedPullRequestSection> | undefined {
  const notification = message.notification;
  if (notification === undefined) return undefined;
  const stamps = monitorPullRequestStamps(notification.source);
  if (stamps.length === 0) return undefined;
  if (stamps.length === 1 && stamps[0]!.section === undefined) {
    return [
      {
        ...stamps[0]!,
        section: {
          text: message.text,
          outcome: notification.outcome,
          summary: notification.summary,
        },
      },
    ];
  }
  if (stamps.some((stamp) => stamp.section === undefined)) return undefined;
  return stamps as ReadonlyArray<StampedPullRequestSection>;
}

/** Merges two queued pull request watch wakes while preserving per-section staleness stamps. */
export function coalescePullRequestWatchWakes(
  existing: Pick<OrchestrationV2ConversationMessage, "text" | "notification">,
  incoming: Pick<OrchestrationV2ConversationMessage, "text" | "notification">,
): { readonly text: string; readonly notification: OrchestrationV2Notification } | undefined {
  const left = stampsWithSections(existing);
  const right = stampsWithSections(incoming);
  if (left === undefined || right === undefined) return undefined;
  const combined = [...left, ...right];
  if (combined.length > MAX_COALESCED_PR_WATCH_SECTIONS) return undefined;
  const wake = combinePullRequestWatchWakes(
    combined.map(({ section }) => ({
      text: section.text,
      notification: {
        source: { kind: "monitor" },
        outcome: section.outcome,
        summary: section.summary,
      },
    })) as [PullRequestWatchWake, ...Array<PullRequestWatchWake>],
    {
      singlePullRequest: new Set(combined.map(threadPullRequestKeyOf)).size === 1,
      stillWatching: stampsStillWatching(combined),
    },
  );
  if (wake.text.length > MAX_COALESCED_PR_WATCH_CHARS) return undefined;
  const [first, ...rest] = combined;
  return {
    text: wake.text,
    notification: {
      ...wake.notification,
      source: {
        kind: "monitor",
        pullRequest: first!,
        ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
      },
    },
  };
}

function withoutSection({ section: _, ...stamp }: MonitorPullRequestStamp) {
  return stamp;
}
