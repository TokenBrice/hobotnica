import type {
  WireAssetCreateUrlResult,
  WireChatAttachment,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Paperclip } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LightboxImage } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";

const attachmentClassName =
  "inline-flex items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-2 py-1 font-mono text-2xs text-[var(--ink-secondary)]";

function splitAttachmentFileName(name: string): {
  readonly stem: string;
  readonly ext: string;
} {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot >= name.length - 1 || name.length - dot > 12) {
    return { stem: name, ext: "" };
  }
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

type Preview = WireAssetCreateUrlResult & { readonly retried: boolean };
type PreviewResult = Preview | { readonly error: string } | null;

export const MessageAttachments = memo(function MessageAttachments({
  attachments,
  onOpenImage,
  className,
  downloadFiles = false,
}: {
  readonly attachments: ReadonlyArray<WireChatAttachment>;
  readonly onOpenImage: (images: ReadonlyArray<LightboxImage>, index: number) => void;
  readonly downloadFiles?: boolean;
  readonly className?: string | undefined;
}) {
  const mintAssetUrl = useCockpitStore((state) => state.mintAssetUrl);
  const [urlsById, setUrlsById] = useState<Readonly<Record<string, Preview | null>>>({});
  const pending = useRef(new Map<string, Promise<PreviewResult>>());
  const galleryRequest = useRef(0);
  const imageAttachments = useMemo(
    () => attachments.filter((attachment) => attachment.type === "image"),
    [attachments],
  );

  const loadImage = useCallback(
    (attachment: WireChatAttachment, retried = false) => {
      const { id } = attachment;
      const existing = pending.current.get(id);
      if (existing) return existing;
      const request = mintAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId: id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
          disposition: "inline",
        },
      })
        .then(
          (result) => ({ ...result, retried }),
          (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
        )
        .then((preview) => {
          if (pending.current.get(id) !== request) return null;
          pending.current.delete(id);
          setUrlsById((prev) => ({ ...prev, [id]: "error" in preview ? null : preview }));
          return preview;
        });
      pending.current.set(id, request);
      return request;
    },
    [mintAssetUrl],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mint signed previews and discard pending gallery work when the message leaves the pane
  useEffect(() => {
    for (const attachment of imageAttachments) void loadImage(attachment);
    return () => {
      galleryRequest.current++;
      pending.current.clear();
    };
  }, [imageAttachments, loadImage]);

  const downloadFile = async (attachment: WireChatAttachment) => {
    try {
      const { relativeUrl } = await mintAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId: attachment.id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
          disposition: "attachment",
        },
      });
      const link = document.createElement("a");
      link.href = relativeUrl;
      link.download = attachment.name;
      link.click();
    } catch (error) {
      useCockpitStore
        .getState()
        .setLastError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleOpenImageAttachment = async (clickedId: string) => {
    const request = ++galleryRequest.current;
    const now = Date.now();
    const previews = await Promise.all(
      imageAttachments.map((attachment) => {
        const cached = urlsById[attachment.id];
        return (
          pending.current.get(attachment.id) ??
          (cached && cached.expiresAt > now ? cached : loadImage(attachment))
        );
      }),
    );
    if (galleryRequest.current !== request) return;
    const gallery: LightboxImage[] = [];
    let targetIndex = -1;
    for (const [index, attachment] of imageAttachments.entries()) {
      const preview = previews[index];
      if (!preview) continue;
      if ("error" in preview) {
        if (attachment.id === clickedId) useCockpitStore.getState().setLastError(preview.error);
        continue;
      }
      if (attachment.id === clickedId) targetIndex = gallery.length;
      gallery.push({ src: preview.relativeUrl, name: attachment.name });
    }
    if (targetIndex >= 0) onOpenImage(gallery, targetIndex);
  };

  return (
    <div className={className ?? "flex flex-wrap gap-2"}>
      {attachments.map((attachment) => {
        const imageUrl = attachment.type === "image" ? urlsById[attachment.id] : undefined;
        if (attachment.type === "image" && imageUrl) {
          return (
            <button
              key={attachment.id}
              type="button"
              onClick={() => void handleOpenImageAttachment(attachment.id)}
              className="cursor-pointer overflow-hidden rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-rail)] hover:border-[var(--ink-secondary)]"
            >
              <img
                key={String(imageUrl.retried)}
                src={imageUrl.relativeUrl}
                onError={() => {
                  if (!imageUrl.retried) void loadImage(attachment, true);
                  else setUrlsById((prev) => ({ ...prev, [attachment.id]: null }));
                }}
                alt={attachment.name}
                className="h-20 w-24 object-cover"
                loading="lazy"
              />
            </button>
          );
        }
        const { stem, ext } = splitAttachmentFileName(attachment.name);
        const label = (
          <>
            <Paperclip className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="inline-flex max-w-[180px] min-w-0 items-baseline">
              <span className="min-w-0 truncate">{stem}</span>
              {ext ? <span className="shrink-0">{ext}</span> : null}
            </span>
          </>
        );
        if (attachment.type === "image" || (downloadFiles && attachment.type === "file")) {
          return (
            <button
              key={attachment.id}
              type="button"
              title={attachment.name}
              onClick={() =>
                void (attachment.type === "image"
                  ? handleOpenImageAttachment(attachment.id)
                  : downloadFile(attachment))
              }
              className={`${attachmentClassName} cursor-pointer hover:border-[var(--ink-secondary)]`}
            >
              {label}
            </button>
          );
        }
        return (
          <span key={attachment.id} title={attachment.name} className={attachmentClassName}>
            {label}
          </span>
        );
      })}
    </div>
  );
});
