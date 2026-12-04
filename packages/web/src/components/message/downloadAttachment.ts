import api from "../../api/client";
import { runDownload, saveUrl, useDownloadInFlight } from "../../utils/desktopDownloads";

/** What an attachment download needs: the attachment's id and the name to save it under. */
export type DownloadableAttachment = { id: string; filename: string };

/** The in-flight key of an attachment's download (utils/desktopDownloads.ts). */
export function attachmentDownloadKey(attachmentId: string): string {
  return `attachment:${attachmentId}`;
}

/**
 * The one attachment download: every surface that offers one (a message's file, video, audio and image cards, the
 * Files panel, the lightbox, the preview hosts) calls it. It asks the API for the file's download address and saves
 * it: in Raft Desktop, in-app into the Downloads folder (#proj-desktop:#55), else the browser's `<a download>`.
 * A second press while it runs does nothing; a failure leaves the card as it was, to press again.
 */
export async function downloadAttachmentById(attachment: DownloadableAttachment): Promise<void> {
  const { id, filename } = attachment;
  await runDownload(attachmentDownloadKey(id), async () => {
    const { data } = await api.get<{ url: string }>(`/attachments/${id}/url?disposition=attachment`);
    await saveUrl(data.url, filename, () => void downloadAttachmentById({ id, filename }));
  }).catch(() => {
    // noop: keep the attachment card interactive for retry
  });
}

/** Whether `attachmentId`'s download is running: its button shows its loading state. */
export function useAttachmentDownloading(attachmentId: string): boolean {
  return useDownloadInFlight(attachmentDownloadKey(attachmentId));
}
