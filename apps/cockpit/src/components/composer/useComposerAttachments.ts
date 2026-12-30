import type {
  WireChatAttachment,
  WirePastedTextAttachmentSource,
  WireSendableChatAttachment,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";

import { clipboardFiles } from "../../state/cockpitHelpers.ts";
import { useCockpitStore, type PendingDraftUpload } from "../../state/cockpitStore.ts";

const EMPTY_PENDING_UPLOADS: ReadonlyArray<PendingDraftUpload> = [];

const previewFilesByDraft = new Map<string, Map<string, File>>();

function trackUploadPreviews(draftKey: string) {
  if (previewFilesByDraft.has(draftKey)) return;
  const previews = new Map<string, File>();
  previewFilesByDraft.set(draftKey, previews);
  // The store removes one upload and appends its result atomically, even across pane switches.
  const unsubscribe = useCockpitStore.subscribe((state, previous) => {
    const pending = state.pendingUploadsByDraftKey[draftKey];
    const before = previous.pendingUploadsByDraftKey[draftKey];
    const attachments = state.draftsByThreadId[draftKey]?.attachments;
    const oldAttachments = previous.draftsByThreadId[draftKey]?.attachments;
    if (pending === before && attachments === oldAttachments) return;
    if (
      before &&
      before.length === (pending?.length ?? 0) + 1 &&
      attachments?.length === (oldAttachments?.length ?? 0) + 1
    ) {
      const upload = before.find((entry) => !pending?.some((other) => other.id === entry.id));
      const added = attachments.at(-1);
      if (upload && added?.type === "image") previews.set(added.id, upload.file);
    }
    for (const id of previews.keys()) {
      if (!attachments?.some((attachment) => attachment.id === id)) previews.delete(id);
    }
    if (!pending?.length && previews.size === 0) {
      previewFilesByDraft.delete(draftKey);
      unsubscribe();
    }
  });
}

export function uploadPreviewFile(draftKey: string, attachmentId: string): File | undefined {
  return previewFilesByDraft.get(draftKey)?.get(attachmentId);
}

export function isSendableChatAttachment(
  attachment: WireChatAttachment,
): attachment is WireSendableChatAttachment {
  return attachment.type === "image" || attachment.type === "file";
}

/** Files from a drop, without folders; null when the drop carried no files at all. */
export function collectDroppedFiles(
  dataTransfer: DataTransfer | null,
): { readonly files: ReadonlyArray<File>; readonly skipped: boolean } | null {
  const allFiles = Array.from(dataTransfer?.files ?? []);
  const fileItems = Array.from(dataTransfer?.items ?? []).filter((item) => item.kind === "file");
  if (allFiles.length === 0 && fileItems.length === 0) return null;
  const files: File[] = [];
  let skipped = false;
  if (fileItems.length > 0) {
    for (const item of fileItems) {
      // Linux Chromium/WebKit report dropped folders with non-zero size, so prefer FileSystemEntry.
      const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      if (entry?.isDirectory) {
        skipped = true;
        continue;
      }
      const file = item.getAsFile();
      if (file === null || (entry === null && file.size === 0 && file.type === "")) {
        skipped = true;
        continue;
      }
      files.push(file);
    }
  } else {
    for (const file of allFiles) {
      if (file.size === 0 && file.type === "") {
        skipped = true;
        continue;
      }
      files.push(file);
    }
  }
  return { files, skipped };
}

export function useComposerAttachments({
  draftKey,
  threadId,
  attachments,
  setComposerError,
}: {
  readonly draftKey: string;
  readonly threadId: string | null;
  readonly attachments: ReadonlyArray<WireChatAttachment>;
  readonly setComposerError: (error: { readonly kind: "skipped_entries" } | null) => void;
}) {
  const pendingUploads = useCockpitStore(
    (state) => state.pendingUploadsByDraftKey[draftKey] ?? EMPTY_PENDING_UPLOADS,
  );
  const startDraftImageUploads = useCockpitStore((state) => state.startDraftImageUploads);
  const retryDraftImageUpload = useCockpitStore((state) => state.retryDraftImageUpload);
  const removeDraftImageUpload = useCockpitStore((state) => state.removeDraftImageUpload);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);

  const uploadingItems = useMemo(
    () => pendingUploads.filter((entry) => entry.status === "uploading"),
    [pendingUploads],
  );
  const hasUploadingAttachments = uploadingItems.length > 0;
  const hasFailedAttachments = pendingUploads.some((entry) => entry.status === "failed");
  const unsupportedAttachmentCount = attachments.filter(
    (entry) => !isSendableChatAttachment(entry),
  ).length;
  const hasUnsupportedAttachments = unsupportedAttachmentCount > 0;
  const hasBlockingAttachments =
    hasUploadingAttachments || hasFailedAttachments || hasUnsupportedAttachments;

  const uploadFiles = (
    files: ReadonlyArray<File>,
    options?: { readonly source?: WirePastedTextAttachmentSource },
  ) => {
    if (files.length === 0) return;
    setComposerError(null);
    if (options === undefined) startDraftImageUploads(draftKey, threadId ?? draftKey, files);
    else startDraftImageUploads(draftKey, threadId ?? draftKey, files, options);
    if (
      typeof URL.createObjectURL === "function" &&
      files.some((file) => file.type.startsWith("image/")) &&
      useCockpitStore.getState().pendingUploadsByDraftKey[draftKey]?.length
    ) {
      trackUploadPreviews(draftKey);
    }
  };

  const handleRetryUpload = (uploadId: string) => {
    setComposerError(null);
    retryDraftImageUpload(draftKey, threadId ?? draftKey, uploadId);
  };

  const handleRemovePendingUpload = (uploadId: string) => {
    removeDraftImageUpload(draftKey, uploadId);
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    const hasFiles = Array.from(event.dataTransfer?.types ?? []).includes("Files");
    if (!hasFiles) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    const hasFiles = Array.from(event.dataTransfer?.types ?? []).includes("Files");
    if (!hasFiles) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!isDragOver && dragDepthRef.current === 0) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const dropped = collectDroppedFiles(event.dataTransfer);
    if (dropped === null) return;
    event.preventDefault();
    uploadFiles(dropped.files);
    if (dropped.skipped) setComposerError({ kind: "skipped_entries" });
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = clipboardFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      uploadFiles(files);
      return;
    }
    const text = event.clipboardData.getData("text/plain");
    if (text.length < 16_000 && text.split(/\r\n?|\n/u, 250).length < 250) return;
    event.preventDefault();
    uploadFiles([new File([text], `pasted-text-${Date.now()}.txt`, { type: "text/plain" })], {
      source: { _tag: "pasted-text" },
    });
  };

  return {
    handleDragEnter,
    handleDragLeave,
    handleDragOver,
    handleDrop,
    handlePaste,
    handleRemovePendingUpload,
    handleRetryUpload,
    hasBlockingAttachments,
    hasFailedAttachments,
    hasUnsupportedAttachments,
    hasUploadingAttachments,
    isDragOver,
    pendingUploads,
    unsupportedAttachmentCount,
    uploadFiles,
    uploadingItems,
  };
}
