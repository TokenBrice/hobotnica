import { Suspense, useLayoutEffect, type ReactNode, type RefObject } from "react";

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

interface StreamColumnProps extends TimelineProps {
  readonly errorBanner: ReactNode;
  readonly hasNeedsYou: boolean;
  readonly fleetVisible: boolean;
  readonly pendingComposerFocusRef: RefObject<string | null>;
  readonly header: Omit<StreamHeaderProps, "fleetVisible">;
  readonly composer: Omit<ComposerProps, "draftKey" | "threadId">;
  readonly aboveComposer?: ReactNode;
}

export function StreamColumn({
  threadId,
  errorBanner,
  hasNeedsYou,
  fleetVisible,
  pendingComposerFocusRef,
  header,
  composer,
  aboveComposer,
  ...timeline
}: StreamColumnProps) {
  const worktreeSetup = useCockpitStore((state) => state.worktreeSetupByThreadId[threadId]);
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
      {worktreeSetup ? (
        <PanelErrorBoundary panelName="Worktree Setup" inline={true}>
          <Suspense fallback={null}>
            <WorktreeSetupStrip
              threadId={threadId}
              snapshot={worktreeSetup}
              retryableRun={retryableRun}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      <Timeline
        key={`timeline:${threadId}`}
        threadId={threadId}
        fleetVisible={fleetVisible}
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
      {aboveComposer}
      <Composer
        key={`composer:${threadId}`}
        draftKey={threadId}
        threadId={threadId}
        {...composer}
      />
    </>
  );
}
