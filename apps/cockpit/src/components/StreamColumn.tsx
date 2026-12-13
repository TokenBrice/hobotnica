import { Suspense, useEffect, useLayoutEffect, type ReactNode, type RefObject } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { Composer, type ComposerProps } from "./Composer.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { StreamHeader, type StreamHeaderProps } from "./StreamHeader.tsx";
import { Timeline, type TimelineProps } from "./Timeline.tsx";

const NeedsYouTray = retryableLazy(() =>
  import("./NeedsYouTray.tsx").then((mod) => ({ default: mod.NeedsYouTray })),
);
const QueueTray = retryableLazy(() =>
  import("./QueueTray.tsx").then((mod) => ({ default: mod.QueueTray })),
);
const WorktreeSetupStrip = retryableLazy(() =>
  import("./WorktreeSetupStrip.tsx").then((mod) => ({ default: mod.WorktreeSetupStrip })),
);

const LimitedThreadStrip = retryableLazy(() =>
  import("./LimitedThreadStrip.tsx").then((mod) => ({ default: mod.LimitedThreadStrip })),
);

const SynapticPlanStrip = retryableLazy(() =>
  import("./synaptic/SynapticPlanStrip.tsx").then((mod) => ({ default: mod.SynapticPlanStrip })),
);

interface StreamColumnProps extends TimelineProps {
  readonly errorBanner: ReactNode;
  readonly hasNeedsYou: boolean;
  readonly fleetVisible: boolean;
  readonly showSynapticPlanStrip?: boolean | undefined;
  readonly pendingComposerFocusRef: RefObject<string | null>;
  readonly header: Omit<StreamHeaderProps, "fleetVisible">;
  readonly composer: Omit<ComposerProps, "draftKey" | "threadId">;
}

export function StreamColumn({
  threadId,
  errorBanner,
  hasNeedsYou,
  fleetVisible,
  showSynapticPlanStrip = false,
  pendingComposerFocusRef,
  header,
  composer,
  ...timeline
}: StreamColumnProps) {
  const snapshot = useCockpitStore((state) => state.worktreeSetupByThreadId[threadId]);
  const worktreePath = useCockpitStore(
    (state) => state.activeThread.projection?.thread.worktreePath,
  );
  const worktreeSetup =
    snapshot?.worktreePath && worktreePath && snapshot.worktreePath !== worktreePath
      ? null
      : snapshot;
  const subscribeWorktreeSetup = useCockpitStore((state) => state.subscribeWorktreeSetup);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribe to the setup stream when opening an already running worktree
  useEffect(() => {
    if (worktreePath) subscribeWorktreeSetup(threadId, { existingOnly: true });
  }, [subscribeWorktreeSetup, threadId, worktreePath]);
  const retryableRun = useCockpitStore(
    (state) =>
      state.activeThread.projection?.runs.find(
        (run) =>
          run.workspacePreparation !== undefined &&
          (run.status === "failed" || run.status === "cancelled" || run.status === "preparing"),
      ) ?? null,
  );
  const hasQueuedRuns = useCockpitStore(
    (state) => state.activeThread.projection?.runs.some((run) => run.status === "queued") ?? false,
  );
  const limited = useCockpitStore((state) => {
    const thread = state.shell.threadsById[threadId];
    return thread?.status === "failed" && thread.lastErrorClass === "usage_limit" ? thread : null;
  });
  const { textareaRef } = composer;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores requested composer focus once the lazy stream commits its textarea
  useLayoutEffect(() => {
    const targetThreadId = pendingComposerFocusRef.current;
    pendingComposerFocusRef.current = null;
    if (targetThreadId === threadId) textareaRef.current?.focus();
  }, [pendingComposerFocusRef, textareaRef, threadId]);

  return (
    <>
      <StreamHeader fleetVisible={fleetVisible} {...header} />
      {errorBanner}
      {worktreeSetup && (limited === null || worktreeSetup.phase === "running") ? (
        <PanelErrorBoundary panelName="Worktree Setup" inline={true}>
          <Suspense fallback={null}>
            <WorktreeSetupStrip
              threadId={threadId}
              snapshot={worktreeSetup}
              retryableRun={retryableRun}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : limited ? (
        <PanelErrorBoundary panelName="Quota limit" inline={true}>
          <Suspense fallback={null}>
            <LimitedThreadStrip
              key={limited.latestRunId}
              threadId={threadId}
              resetAt={limited.usageLimitResetAt}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      {showSynapticPlanStrip ? (
        <PanelErrorBoundary panelName="Mission Plan" inline={true}>
          <Suspense fallback={null}>
            <SynapticPlanStrip threadId={threadId} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      <Timeline
        key={`timeline:${threadId}`}
        threadId={threadId}
        fleetVisible={fleetVisible}
        hideRunControlBar={showSynapticPlanStrip}
        {...timeline}
      />
      {hasNeedsYou ? (
        <PanelErrorBoundary panelName="Needs You" inline={true}>
          <Suspense fallback={null}>
            <NeedsYouTray threadId={threadId} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      {hasQueuedRuns ? (
        <PanelErrorBoundary panelName="Queued Messages" inline={true}>
          <Suspense fallback={null}>
            <QueueTray threadId={threadId} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      <Composer
        key={`composer:${threadId}`}
        draftKey={threadId}
        threadId={threadId}
        {...composer}
      />
    </>
  );
}
