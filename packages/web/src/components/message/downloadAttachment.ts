import axios from "axios";
import { useCallback } from "react";
import { createIntl, createIntlCache } from "react-intl";
import api from "../../api/client";
import { DEFAULT_LOCALE } from "../../i18n/locale";
import { shownLocaleMessages } from "../../i18n/messages";
import type { DesktopDownloadKey, DesktopSavedDownload } from "@botiverse/raft-shared";
import {
  cancelDownload,
  runDownload,
  saveUrl,
  useDownloadInFlight,
  useDownloadProgress,
  useSavedDownload,
} from "../../utils/desktopDownloads";
import type { DownloadProgress } from "../../utils/desktopDownloads";
import { closeToast, showToast } from "../toastBridge";

/** What an attachment download needs: the attachment's id and the name to save it under. */
export type DownloadableAttachment = { id: string; filename: string };

/**
 * The key of an attachment's download (utils/desktopDownloads.ts): what is in flight, and what main keeps beside it
 * to find it saved again (raftDesktop.downloads findSaved). Attachment ids are UUIDs, so it passes main's downloadKey.
 */
export function attachmentDownloadKey(attachmentId: string): DesktopDownloadKey {
  return `attachment:${attachmentId}` as DesktopDownloadKey;
}

/**
 * The one attachment download: every surface that offers one (a message's file, video, audio and image cards, the
 * Files panel, the lightbox, the preview hosts) calls it. It asks the API for the file's download address and saves
 * it: in Raft Desktop, in-app into the Downloads folder (#proj-desktop:#55), else the browser's `<a download>`.
 * A second press while it runs does nothing. A failure leaves the card as it was and says so: "Couldn't download
 * {file}" with Try again (#triage:#786). A desktop save that fails resolves (DesktopDownloadToasts already says so),
 * so only what throws here (the address request, or the save itself) is told; a cancelled request is not.
 */
export async function downloadAttachmentById(attachment: DownloadableAttachment): Promise<void> {
  const { id, filename } = attachment;
  await runDownload(attachmentDownloadKey(id), async () => {
    const { data } = await api.get<{ url: string }>(`/attachments/${id}/url?disposition=attachment`);
    await saveUrl(data.url, filename, () => void downloadAttachmentById({ id, filename }), attachmentDownloadKey(id));
  }).catch((error: unknown) => {
    if (isCancelled(error)) return;
    showDownloadFailedToast(attachment);
  });
}

const intlCache = createIntlCache();

/** The failed toast, in the shown language; its Try again closes it and downloads it again (as the desktop's does). */
function showDownloadFailedToast({ id, filename }: DownloadableAttachment): void {
  const { locale, messages } = shownLocaleMessages();
  const intl = createIntl({ locale, defaultLocale: DEFAULT_LOCALE, messages }, intlCache);
  const toastId: string | null = showToast({
    type: "error",
    title: intl.formatMessage({ id: "message.attachment.downloadFailed" }, { file: filename }),
    data: { fileTitle: { messageId: "message.attachment.downloadFailed", file: filename } },
    actionProps: {
      children: intl.formatMessage({ id: "message.attachment.downloadRetry" }),
      onClick: () => {
        closeToast(toastId);
        void downloadAttachmentById({ id, filename });
      },
    },
  });
}

/** A request the app called off (axios's cancel, a DOM abort): nobody is told it failed. */
function isCancelled(error: unknown): boolean {
  return axios.isCancel(error) || (error as { name?: unknown } | null)?.name === "AbortError";
}

/**
 * An attachment's download as its button shows it (#triage:#786): `downloading` while it runs (the API call
 * included); `progress` once the desktop took it (a ring, its percentage once the size is known), and then a press
 * cancels it (`cancel`, null when the shell can't).
 */
export function useAttachmentDownload(attachmentId: string): { downloading: boolean; progress: DownloadProgress | null; cancel: (() => void) | null } {
  const key = attachmentDownloadKey(attachmentId);
  const downloading = useDownloadInFlight(key);
  const progress = useDownloadProgress(key);
  const cancellable = progress?.cancellable === true;
  const cancel = useCallback(() => void cancelDownload(key), [key]);
  return { downloading: downloading || progress !== null, progress, cancel: cancellable ? cancel : null };
}

/** The attachment's saved file on this machine (Raft Desktop), or null: its card then offers Open / Show in folder. */
export function useAttachmentSaved(attachmentId: string, enabled = true): DesktopSavedDownload | null {
  return useSavedDownload(enabled ? attachmentDownloadKey(attachmentId) : null);
}
