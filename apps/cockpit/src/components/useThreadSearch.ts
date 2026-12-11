import type { WireOrchestrationV2SearchThreadsResult as SearchResult } from "@hobotnica/contracts/cockpitWireTypes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCockpitStore } from "../state/cockpitStore.ts";

function appendPage(previous: SearchResult, page: SearchResult): SearchResult {
  const matches = new Map(previous.matches.map((match) => [match.threadId, match]));
  for (const match of page.matches) {
    if (!matches.has(match.threadId)) matches.set(match.threadId, match);
  }
  const threads = new Map(previous.threads?.map((thread) => [thread.id, thread]));
  for (const thread of page.threads ?? []) threads.set(thread.id, thread);
  return { ...page, matches: [...matches.values()], threads: [...threads.values()] };
}

export function useThreadSearch(query: string, debounceMs: number, projectId?: string | null) {
  const search = useCockpitStore((state) => state.searchThreads);
  const before = useCockpitStore((state) => state.shell.olderSettled?.before);
  const request = useMemo(
    () => ({
      query: query.slice(0, 200),
      limit: 25,
      ...(projectId ? { projectIds: [projectId] } : {}),
      ...(before ? { olderSettledBefore: before } : {}),
    }),
    [before, projectId, query],
  );
  const sequence = useRef(0);
  const [state, setState] = useState<{
    request: typeof request;
    data: SearchResult | null;
    loading: boolean;
    error: string | null;
  } | null>(null);

  const load = useCallback(
    async (previous: SearchResult | null) => {
      const id = ++sequence.current;
      setState({ request, data: previous, loading: true, error: null });
      try {
        const page = await search({
          ...request,
          ...(previous?.nextCursor ? { cursor: previous.nextCursor } : {}),
        });
        if (id !== sequence.current) return;
        setState({
          request,
          data: previous ? appendPage(previous, page) : page,
          loading: false,
          error: null,
        });
      } catch (error) {
        if (id !== sequence.current) return;
        setState({
          request,
          data: previous,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [request, search],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- debounce the server search and invalidate replies after the query or scope changes
  useEffect(() => {
    if (request.query.length < 2) return;
    const timer = setTimeout(() => void load(null), debounceMs);
    return () => {
      clearTimeout(timer);
      sequence.current++;
    };
  }, [debounceMs, load, request]);

  const current = state?.request === request ? state : null;
  return {
    data: current?.data ?? null,
    loading: current?.loading ?? false,
    error: current?.error ?? null,
    continueSearch:
      current?.data?.nextCursor || current?.error ? () => void load(current.data) : null,
  };
}
