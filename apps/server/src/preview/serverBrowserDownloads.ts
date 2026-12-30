// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Playwright callbacks run outside the Effect runtime.

import {
  type PreviewAutomationUploadInput,
  type PreviewNavStatus,
  type ThreadId,
} from "@hobotnica/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { constVoid } from "effect/Function";
import * as Schema from "effect/Schema";
import type { Download, FileChooser, Page } from "playwright-core";

import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { BrowserControlInterrupted, type SessionControl } from "./SessionControl.ts";

export interface ServerDownload {
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly completedAt: string;
}

export interface ServerFileChooser {
  readonly chooser: FileChooser;
  readonly accept: string;
}

export interface AbortedNavigationState {
  readonly url: string;
  readonly generation: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface ServerDownloadTab {
  readonly threadId: ThreadId;
  readonly tabId: string;
  readonly page: Page;
  readonly control: SessionControl;
  readonly downloads: Array<ServerDownload>;
  readonly activeRequests?: number;
  readonly working?: number;
  fileChooser: ServerFileChooser | null;
  loading: boolean;
  closing: boolean;
  navigationGeneration: number;
  abortedNavigation: AbortedNavigationState | null;
}

class ServerBrowserStartupCleanupError extends Schema.TaggedError<ServerBrowserStartupCleanupError>()(
  "ServerBrowserStartupCleanupError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The server preview could not clear ${this.path} from an earlier run.`;
  }
}

const DOWNLOAD_LIMIT = 20;
const ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS = 5_000;
const DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;
const GLOBAL_DOWNLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;

const parseIpv4Octets = (host: string): readonly [number, number, number, number] | null => {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
};

const parseIpv6Words = (host: string): readonly number[] | null => {
  if (!host.includes(":")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;

  const parseSegment = (segment: string, allowIpv4Tail: boolean): Array<number> | null => {
    if (segment === "") return [];
    const tokens = segment.split(":");
    const words: Array<number> = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes(".")) {
        const octets = parseIpv4Octets(token);
        if (octets === null) return null;
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        words.push(Number.parseInt(token, 16));
      }
    }
    return words;
  };

  if (halves.length === 1) {
    const words = parseSegment(halves[0]!, true);
    return words !== null && words.length === 8 ? words : null;
  }

  const left = parseSegment(halves[0]!, false);
  const right = parseSegment(halves[1]!, true);
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
};

const isLinkLocalHost = (rawHostname: string): boolean => {
  const bare = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/u, "")
    .replace(/\.+$/u, "");
  if (bare.length === 0) return false;

  const ipv4 = parseIpv4Octets(bare);
  if (ipv4 !== null) {
    return ipv4[0] === 169 && ipv4[1] === 254;
  }

  const ipv6 = parseIpv6Words(bare);
  if (ipv6 === null) return false;

  // fe80::/10 link-local unicast (0xfe80..0xfebf)
  if ((ipv6[0]! & 0xffc0) === 0xfe80) return true;

  // IPv4-mapped IPv6 ::ffff:169.254.0.0/16 (0:0:0:0:0:ffff:a9fe:xxxx)
  return (
    ipv6[0] === 0 &&
    ipv6[1] === 0 &&
    ipv6[2] === 0 &&
    ipv6[3] === 0 &&
    ipv6[4] === 0 &&
    ipv6[5] === 0xffff &&
    ipv6[6] === 0xa9fe
  );
};

/** Blocks link-local cloud metadata IP ranges (169.254.0.0/16, fe80::/10, and ::ffff:169.254.0.0/16). */
export const isBlockedLinkLocalUrl = (rawUrl: string): boolean => {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;

  const tryParse = (candidate: string): URL | null => {
    const direct = URL.parse(candidate);
    if (direct !== null) return direct;
    // Strip IPv6 zone identifiers (e.g. [fe80::1%25eth0]) that WHATWG URL rejects.
    const withoutZone = candidate.replace(/(\[[0-9a-f:.]+)%[^\]/]+(\])/i, "$1$2");
    return withoutZone !== candidate ? URL.parse(withoutZone) : null;
  };

  const parsed = tryParse(trimmed);
  if (parsed === null) return false;
  if (parsed.protocol === "blob:") {
    return isBlockedLinkLocalUrl(parsed.pathname);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return isLinkLocalHost(parsed.hostname);
};

export const assertAllowedServerBrowserUrl = (rawUrl: string): void => {
  if (!isBlockedLinkLocalUrl(rawUrl)) return;
  throw new ServerBrowserPage.ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: `Blocked navigation to link-local metadata address: ${ServerBrowserPage.withoutDataPayload(rawUrl).slice(0, 2048)}.`,
  });
};

/** Playwright reads a timeout of 0 as none, so an expired deadline still gets 1ms. */
const remainingMs = (deadlineMs: number) => Math.max(1, Math.floor(deadlineMs - performance.now()));

const tabDownloadKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

// Saved downloads are indexed in memory, and a launcher outlives its Chrome only when a run
// ended abruptly, so earlier runs' files there have no live owner.
export const clearStartupDirectories = (paths: ReadonlyArray<string>) =>
  Effect.forEach(
    paths,
    (path) =>
      Effect.tryPromise({
        try: () => NodeFSP.rm(path, { recursive: true, force: true }),
        catch: (cause) => new ServerBrowserStartupCleanupError({ path, cause }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("server preview could not clear an earlier run's files", { cause }),
        ),
      ),
    { discard: true },
  );

// Not isConnected: upload helpers often click an input never added to the page. The handle's
// context is destroyed with its document, so a replaced document rejects.
const isFileChooserCurrent = (chooser: FileChooser) =>
  chooser
    .element()
    .evaluate(
      (element) =>
        element.ownerDocument === (globalThis as unknown as { document: unknown }).document,
    )
    .catch(() => false);

const offerFileChooser = async (tab: ServerDownloadTab, chooser: FileChooser) => {
  const accept =
    (await chooser
      .element()
      .getAttribute("accept")
      .catch(() => null)) ?? "";
  if (!(await isFileChooserCurrent(chooser))) return;
  tab.fileChooser = {
    chooser,
    accept: accept.slice(0, 1024),
  };
};

export const createServerBrowserDownloads = <TTab extends ServerDownloadTab>(deps: {
  readonly downloadsRoot: string;
  readonly maxTotalBytes?: number;
  readonly report: (tab: TTab, navStatus: PreviewNavStatus) => void;
  readonly reportLoaded: (tab: TTab) => Promise<void>;
  readonly readUploads: (
    threadId: ThreadId,
    paths: ReadonlyArray<string>,
  ) => Promise<Array<{ name: string; mimeType: string; buffer: Buffer }>>;
  readonly logWarning: (message: string, cause: unknown) => void;
}) => {
  const maxTotalBytes = Math.max(0, deps.maxTotalBytes ?? GLOBAL_DOWNLOAD_MAX_BYTES);
  const maxSingleBytes = Math.min(DOWNLOAD_MAX_BYTES, maxTotalBytes);

  interface TrackedDownload {
    readonly tab: TTab;
    readonly entry: ServerDownload;
  }

  // Insertion order tracks completed download age for global LRU quota eviction.
  const trackedDownloads = new Set<TrackedDownload>();
  let totalDownloadBytes = 0;

  // Tab ids are opaque server strings; hashing keeps them out of the path.
  const downloadDir = (tab: TTab) =>
    NodePath.join(
      deps.downloadsRoot,
      NodeCrypto.createHash("sha256").update(tabDownloadKey(tab.threadId, tab.tabId)).digest("hex"),
    );

  const clearAbortedNavigation = (tab: TTab) => {
    if (tab.abortedNavigation !== null) clearTimeout(tab.abortedNavigation.timer);
    tab.abortedNavigation = null;
  };

  const settleAbortedNavigation = (
    tab: TTab,
    generation: number,
    url: string,
    offered: { readonly id: string; readonly fileName: string } | undefined,
  ) => {
    if (tab.navigationGeneration !== generation) return;
    tab.loading = false;
    if (tab.page.url() !== "about:blank") {
      void deps.reportLoaded(tab);
      return;
    }
    deps.report(tab, {
      _tag: "LoadFailed",
      url: ServerBrowserPage.withoutDataPayload(url).slice(0, 2048),
      title: "",
      code: -3,
      description: "ERR_ABORTED",
      ...(offered === undefined ? {} : { download: offered }),
    });
  };

  const scheduleAbortedNavigation = (tab: TTab, url: string) => {
    const navigationGeneration = tab.navigationGeneration;
    clearAbortedNavigation(tab);
    tab.abortedNavigation = {
      url,
      generation: navigationGeneration,
      timer: setTimeout(() => {
        if (tab.abortedNavigation?.generation !== navigationGeneration) return;
        tab.abortedNavigation = null;
        if (!tab.closing) settleAbortedNavigation(tab, navigationGeneration, url, undefined);
      }, ABORTED_NAVIGATION_DOWNLOAD_WAIT_MS),
    };
  };

  const saveDownload = async (tab: TTab, download: Download) => {
    const id = NodeCrypto.randomUUID();
    // Clients infer the viewer from the path. Keep only a short extension from the page.
    const suggested = download.suggestedFilename();
    const extension = NodePath.extname(suggested).toLowerCase();
    const path = NodePath.join(
      downloadDir(tab),
      /^\.[a-z0-9]{1,10}$/.test(extension) ? `${id}${extension}` : id,
    );
    const rawDownloadUrl = download.url();
    const navigation =
      rawDownloadUrl === tab.abortedNavigation?.url ? tab.abortedNavigation.generation : null;
    if (navigation !== null) clearAbortedNavigation(tab);
    let offered: { readonly id: string; readonly fileName: string } | undefined;
    try {
      if (isBlockedLinkLocalUrl(rawDownloadUrl)) {
        deps.logWarning("blocked server preview download from link-local metadata address", {
          url: ServerBrowserPage.withoutDataPayload(rawDownloadUrl).slice(0, 2048),
        });
        return;
      }
      if (await download.failure()) return;
      const artifact = await download.path();
      const artifactSize = (await NodeFSP.stat(artifact)).size;
      if (tab.closing || artifactSize > maxSingleBytes) {
        if (!tab.closing && artifactSize > maxSingleBytes) {
          deps.logWarning("server preview download exceeded disk quota", {
            sizeBytes: artifactSize,
            maxSingleBytes,
          });
        }
        return;
      }
      await NodeFSP.mkdir(downloadDir(tab), { recursive: true, mode: 0o700 });
      // mkdir leaves the mode of a folder that already exists, such as one an older build made.
      await NodeFSP.chmod(downloadDir(tab), 0o700);
      await download.saveAs(path);
      // saveAs copies with the process umask; a download should stay readable by its owner only.
      await NodeFSP.chmod(path, 0o600);
      const { size } = await NodeFSP.stat(path);
      if (tab.closing || size > maxSingleBytes) {
        await NodeFSP.rm(path, { force: true });
        if (!tab.closing && size > maxSingleBytes) {
          deps.logWarning("server preview download exceeded disk quota", {
            sizeBytes: size,
            maxSingleBytes,
          });
        }
        return;
      }
      const saved: ServerDownload = {
        fileName: suggested.slice(0, 255) || "download",
        path,
        sizeBytes: size,
        url: ServerBrowserPage.withoutDataPayload(rawDownloadUrl).slice(0, 2048),
        completedAt: new Date().toISOString(),
      };
      const evictedPaths: Array<string> = [];
      const tracked: TrackedDownload = { tab, entry: saved };
      tab.downloads.push(saved);
      trackedDownloads.add(tracked);
      totalDownloadBytes += saved.sizeBytes;

      const evictTracked = (candidate: TrackedDownload) => {
        if (!trackedDownloads.delete(candidate)) return;
        totalDownloadBytes -= candidate.entry.sizeBytes;
        const index = candidate.tab.downloads.indexOf(candidate.entry);
        if (index !== -1) candidate.tab.downloads.splice(index, 1);
        evictedPaths.push(candidate.entry.path);
      };

      while (tab.downloads.length > DOWNLOAD_LIMIT) {
        const oldest = tab.downloads[0]!;
        let removed = false;
        for (const candidate of trackedDownloads) {
          if (candidate.entry === oldest) {
            evictTracked(candidate);
            removed = true;
            break;
          }
        }
        if (!removed) {
          tab.downloads.shift();
          evictedPaths.push(oldest.path);
        }
      }

      if (totalDownloadBytes > maxTotalBytes) {
        // Evict oldest completed artifacts from inactive tabs first, then any oldest completed artifact.
        for (const candidate of trackedDownloads) {
          if (totalDownloadBytes <= maxTotalBytes) break;
          if (candidate === tracked) continue;
          if ((candidate.tab.activeRequests ?? 0) === 0 && (candidate.tab.working ?? 0) === 0) {
            evictTracked(candidate);
          }
        }
        for (const candidate of trackedDownloads) {
          if (totalDownloadBytes <= maxTotalBytes) break;
          if (candidate === tracked) continue;
          evictTracked(candidate);
        }
      }

      for (const evictedPath of evictedPaths) {
        await NodeFSP.rm(evictedPath, { force: true }).catch(constVoid);
      }
      offered = { id, fileName: saved.fileName };
    } catch (cause) {
      await NodeFSP.rm(path, { force: true }).catch(constVoid);
      deps.logWarning("server preview download failed", cause);
    } finally {
      if (navigation !== null && !tab.closing) {
        settleAbortedNavigation(tab, navigation, rawDownloadUrl, offered);
      }
      // saveAs copies the artifact; cached profile contexts otherwise retain the original.
      await download.delete().catch(constVoid);
    }
  };

  const refreshFileChooserOnNavigation = (tab: TTab) => {
    const open = tab.fileChooser;
    if (open) {
      void isFileChooserCurrent(open.chooser).then((current) => {
        if (!current && tab.fileChooser?.chooser === open.chooser) tab.fileChooser = null;
      });
    }
  };

  const attachPageListeners = (tab: TTab) => {
    let pendingFileChooserOffer = Promise.resolve();
    tab.page.on("download", (download) => void saveDownload(tab, download));
    tab.page.on("filechooser", (chooser) => {
      pendingFileChooserOffer = pendingFileChooserOffer
        .then(() => offerFileChooser(tab, chooser))
        .catch(constVoid);
      return pendingFileChooserOffer;
    });
  };

  const uploadFiles = async (
    tab: TTab,
    { paths, ...target }: PreviewAutomationUploadInput,
    deadlineMs: number,
  ) => {
    const relative = paths.find((path) => !NodePath.isAbsolute(path));
    if (relative !== undefined)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `Upload paths must be absolute: ${relative}`,
      });
    const open = tab.fileChooser;
    const generation = tab.control.generation;
    const files = await deps.readUploads(tab.threadId, paths);
    if (generation !== tab.control.generation) throw new BrowserControlInterrupted();
    if (performance.now() >= deadlineMs)
      throw new DOMException("Upload expired while reading files.", "TimeoutError");
    const timeout = remainingMs(deadlineMs);
    if (await ServerBrowserPage.setInputFiles(tab.page, { ...target, timeoutMs: timeout }, files))
      return undefined;
    if (!open || tab.fileChooser !== open)
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message:
          "The file picker is missing or changed. Click the upload control again, or pass the file input's locator.",
      });
    if (files.length > 1 && !open.chooser.isMultiple())
      throw new ServerBrowserPage.ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: "This file picker accepts one file.",
      });
    if (files.length > 0) await open.chooser.setFiles(files, { timeout });
    if (tab.fileChooser === open) tab.fileChooser = null;
    return undefined;
  };

  const cleanupTabDownloads = (tab: TTab) => {
    for (const candidate of trackedDownloads) {
      if (candidate.tab === tab) {
        trackedDownloads.delete(candidate);
        totalDownloadBytes -= candidate.entry.sizeBytes;
      }
    }
    tab.downloads.length = 0;
    void NodeFSP.rm(downloadDir(tab), { recursive: true, force: true }).catch(constVoid);
  };

  const fileChooserStatus = (tab: TTab) =>
    tab.fileChooser
      ? { multiple: tab.fileChooser.chooser.isMultiple(), accept: tab.fileChooser.accept }
      : null;

  const downloadsStatus = (tab: TTab) =>
    tab.downloads.map(({ fileName, path, sizeBytes, url, completedAt }) => ({
      fileName,
      path,
      sizeBytes,
      url,
      completedAt,
    }));

  return {
    clearAbortedNavigation,
    settleAbortedNavigation,
    scheduleAbortedNavigation,
    refreshFileChooserOnNavigation,
    attachPageListeners,
    uploadFiles,
    cleanupTabDownloads,
    fileChooserStatus,
    downloadsStatus,
  };
};
