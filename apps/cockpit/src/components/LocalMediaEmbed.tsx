import { Paperclip } from "lucide-react";
import { useEffect, useState } from "react";

import { useT } from "../i18n/index.ts";
import type { LocalMarkdownMedia } from "../markdown/sanitizeBridge.ts";
import { resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";

interface MediaUrl {
  readonly relativeUrl: string;
  readonly expiresAt: number;
}

interface CacheEntry {
  readonly promise: Promise<MediaUrl | undefined>;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Map<string, (url?: MediaUrl) => void>>();
let resetGeneration = 0;

export function resetLocalMediaEmbedCacheForTest(): void {
  resetGeneration += 1;
  cache.clear();
  pending.clear();
}

function mint(threadId: string, messageId: string, path: string, failed?: CacheEntry): CacheEntry {
  const messageKey = JSON.stringify([threadId, messageId]);
  const key = JSON.stringify([messageKey, path]);
  const existing = cache.get(key);
  if (existing && existing !== failed && existing.expiresAt > Date.now()) return existing;

  let batch = pending.get(messageKey);
  if (batch === undefined) {
    batch = new Map();
    const requests = batch;
    const generation = resetGeneration;
    pending.set(messageKey, requests);
    queueMicrotask(async () => {
      if (pending.get(messageKey) === requests) pending.delete(messageKey);
      if (generation !== resetGeneration) return;
      const paths = [...requests.keys()];
      for (let offset = 0; offset < paths.length; offset += 32) {
        const chunk = paths.slice(offset, offset + 32);
        try {
          const urls = await useCockpitStore.getState().mintMarkdownMediaUrls({
            threadId,
            messageId,
            paths: chunk,
          });
          if (generation !== resetGeneration) return;
          const byPath = new Map(urls.map((url) => [url.path, url]));
          for (const path of chunk) requests.get(path)?.(byPath.get(path));
        } catch {
          if (generation !== resetGeneration) return;
          for (const path of chunk) requests.get(path)?.();
        }
      }
    });
  }
  const requests = batch;
  const promise = new Promise<MediaUrl | undefined>((resolve) => requests.set(path, resolve));
  const entry = { promise, expiresAt: Infinity };
  cache.set(key, entry);
  void promise.then((url) => {
    const now = Date.now();
    entry.expiresAt = Math.min(url?.expiresAt ?? now, now + 45 * 60_000);
    if (cache.get(key) !== entry) return;
    if (!url) cache.delete(key);
    if (cache.size > 512) {
      for (const [oldestKey, oldest] of cache) {
        if (oldest.expiresAt === Infinity) continue;
        cache.delete(oldestKey);
        if (cache.size <= 512) break;
      }
    }
  });
  return entry;
}

export function LocalMediaEmbed({
  threadId,
  messageId,
  path,
  mediaKind,
  alt,
  streaming,
}: LocalMarkdownMedia & {
  readonly threadId: string;
  readonly messageId: string;
  readonly streaming: boolean;
}) {
  const t = useT("timeline");
  const [failure, setFailure] = useState<CacheEntry>();
  const [loaded, setLoaded] = useState<{ readonly entry: CacheEntry; readonly url: string }>();
  const [unavailable, setUnavailable] = useState(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribes to the signed URL request shared by matching embeds while mounted
  useEffect(() => {
    if (streaming || mediaKind !== "image") return;
    let active = true;
    const load = () => {
      const entry = mint(threadId, messageId, path, failure);
      void entry.promise.then((url) => {
        if (!active || !url) return;
        unsubscribe();
        setLoaded({ entry, url: url.relativeUrl });
      });
      return entry;
    };
    let entry = load();
    const unsubscribe = useCockpitStore.subscribe((state, previous) => {
      if (state.connectionState !== "connected" || previous.connectionState === "connected") return;
      const attempt = entry;
      void attempt.promise.then((url) => {
        if (
          active &&
          !url &&
          entry === attempt &&
          useCockpitStore.getState().connectionState === "connected"
        ) {
          entry = load();
        }
      });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [threadId, messageId, path, mediaKind, streaming, failure]);

  if (streaming) return <span>{alt}</span>;
  if (mediaKind !== "image") {
    // WebKitGTK aborts on HTMLMediaElement when optional GStreamer plugins are absent (even preload="none").
    const label = alt.trim() || (mediaKind === "video" ? t("video") : t("audio"));
    const openExternalMedia = () => {
      const { openInEditor, serverConfig } = useCockpitStore.getState();
      const config = serverConfig.config;
      const available = config?.availableEditors;
      const editor =
        !available || available.length === 0 || available.includes("file-manager")
          ? "file-manager"
          : resolvePreferredEditor(available);
      void openInEditor({
        editor,
        cwd: path,
        ...(editor === "file-manager" && config?.shellRevealInFileManager ? { reveal: true } : {}),
      }).catch(() => undefined);
    };
    return (
      <button
        type="button"
        title={path}
        onClick={openExternalMedia}
        className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
      >
        <Paperclip className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
  }
  if (unavailable || !loaded || loaded.entry === failure) return <span>{alt}</span>;
  const onError = () => {
    if (failure) setUnavailable(true);
    else setFailure(loaded.entry);
  };
  return <img src={loaded.url} alt={alt} onError={onError} />;
}
