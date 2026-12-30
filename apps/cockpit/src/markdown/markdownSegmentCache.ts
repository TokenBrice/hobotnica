import type { MarkdownSegment } from "../components/MarkdownContent.tsx";

const MAX_ENTRIES = 256;
const MAX_BYTES = 4 * 1024 * 1024;

function segmentBytes(segments: ReadonlyArray<MarkdownSegment>): number {
  let bytes = 0;
  for (const segment of segments) {
    bytes += 64 + 2 * segment.key.length;
    if (segment.kind === "html" || segment.kind === "table") bytes += 2 * segment.html.length;
    if (segment.kind === "table" && segment.children) bytes += segmentBytes(segment.children);
    if (segment.kind === "code") bytes += 2 * (segment.code.length + segment.language.length);
    if (segment.kind === "local-media") bytes += 2 * (segment.path.length + segment.alt.length);
    if (segment.kind === "container") {
      bytes +=
        2 *
          ((segment.href?.length ?? 0) +
            (segment.target?.length ?? 0) +
            (segment.rel?.length ?? 0)) +
        segmentBytes(segment.children);
    }
  }
  return bytes;
}

export interface MarkdownSegmentCache {
  (
    text: string,
    optionsKey: string,
    streaming: boolean,
    allowLocalMedia: boolean,
    parse: () => ReadonlyArray<MarkdownSegment>,
  ): ReadonlyArray<MarkdownSegment>;
  readonly clear: () => void;
}

export function createMarkdownSegmentCache(): MarkdownSegmentCache {
  const entries = new Map<
    string,
    { readonly segments: ReadonlyArray<MarkdownSegment>; readonly bytes: number }
  >();
  let totalBytes = 0;

  const get = (
    text: string,
    optionsKey: string,
    streaming: boolean,
    allowLocalMedia: boolean,
    parse: () => ReadonlyArray<MarkdownSegment>,
  ): ReadonlyArray<MarkdownSegment> => {
    if (streaming) return parse();

    const key = `${allowLocalMedia}:${optionsKey.length}:${optionsKey}${text}`;
    const hit = entries.get(key);
    if (hit !== undefined) {
      entries.delete(key);
      entries.set(key, hit);
      return hit.segments;
    }

    const segments = parse();
    const bytes = 64 + 2 * key.length + segmentBytes(segments);
    if (bytes > MAX_BYTES) return segments;

    entries.set(key, { segments, bytes });
    totalBytes += bytes;
    while (entries.size > MAX_ENTRIES || totalBytes > MAX_BYTES) {
      const [oldestKey, oldest] = entries.entries().next().value!;
      entries.delete(oldestKey);
      totalBytes -= oldest.bytes;
    }
    return segments;
  };

  return Object.assign(get, {
    clear: () => {
      entries.clear();
      totalBytes = 0;
    },
  });
}
