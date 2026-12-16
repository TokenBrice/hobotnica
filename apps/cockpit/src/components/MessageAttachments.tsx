import type { WireChatAttachment } from "@hobotnica/contracts/cockpitWireTypes";
import { Paperclip } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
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
  const [urlsById, setUrlsById] = useState<Readonly<Record<string, string>>>({});

  const imageAttachments = useMemo(
    () => attachments.filter((attachment) => attachment.type === "image"),
    [attachments],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mints inline asset URLs for all image attachments in a message so lightbox receives full gallery
  useEffect(() => {
    let cancelled = false;
    for (const attachment of imageAttachments) {
      void mintAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId: attachment.id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
          disposition: "inline",
        },
      })
        .then((res) => {
          if (cancelled) return;
          setUrlsById((prev) =>
            prev[attachment.id] === res.relativeUrl
              ? prev
              : { ...prev, [attachment.id]: res.relativeUrl },
          );
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [imageAttachments, mintAssetUrl]);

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

  const handleOpenImageAttachment = (clickedId: string) => {
    const gallery: LightboxImage[] = [];
    let targetIndex = 0;
    for (const att of imageAttachments) {
      const src = urlsById[att.id];
      if (!src) continue;
      if (att.id === clickedId) {
        targetIndex = gallery.length;
      }
      gallery.push({ src, name: att.name });
    }
    if (gallery.length > 0) {
      onOpenImage(gallery, targetIndex);
    }
  };

  return (
    <div className={className ?? "flex flex-wrap gap-2"}>
      {attachments.map((attachment) => {
        const imageUrl = attachment.type === "image" ? urlsById[attachment.id] : undefined;
        if (attachment.type === "image" && imageUrl !== undefined) {
          return (
            <button
              key={attachment.id}
              type="button"
              onClick={() => handleOpenImageAttachment(attachment.id)}
              className="cursor-pointer overflow-hidden rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-rail)] hover:border-[var(--ink-secondary)]"
            >
              <img
                src={imageUrl}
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
        if (downloadFiles && attachment.type === "file") {
          return (
            <button
              key={attachment.id}
              type="button"
              title={attachment.name}
              onClick={() => void downloadFile(attachment)}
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
