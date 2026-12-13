import {
  isAudioPreviewAttachment,
  isDocumentPreviewAttachment,
  isHtmlPreviewAttachment,
  isVideoPreviewAttachment,
} from "../../components/message/attachmentPreview";
import { downloadAttachmentById } from "../../components/message/downloadAttachment";
import { openDocumentPreview } from "../../components/message/openDocumentPreview";
import { openMediaPreview } from "../../components/message/openMediaPreview";
import { isPreviewableImageAttachment } from "../../components/message/urlImageFallback";
import { raiseMainWindow } from "../../features/objectWindows/raiseMainWindow";
import { useImageLightboxStore } from "../../store/imageLightboxStore";
import type { MessageAttachment } from "../../store/messageStore";
import type { FileObjectRef, OpenOptions } from "../openObject";
import { startedInObjectWindow } from "./triggerElement";

function attachmentOf(ref: FileObjectRef): MessageAttachment {
  const { file } = ref;
  return {
    id: ref.fileId,
    filename: file.filename,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    width: file.width ?? null,
    height: file.height ?? null,
    thumbnailUrl: file.thumbnailUrl ?? null,
  };
}

/**
 * Opens a file's preview the way it opens today, by where it was clicked:
 *
 * - `from: "panel"` (the channel's Files panel, ChannelFilesPanel openPreview):
 *   image → the lightbox with that one image; document / HTML / video / audio
 *   → their preview, downloading when previews are off; anything else
 *   downloads. Started in an object window (known from the trigger element:
 *   pass `trigger` or `triggerEl`), the main window is raised first.
 * - anywhere else (a message's attachment, MessageItem): the same kinds, with
 *   the host message as the preview's comment context when given; only
 *   document and audio fall back to a download, as there; anything else
 *   downloads (a forwarded attachment). A message's images open as one image:
 *   the message's gallery stays the caller's until Phase 2, and so does
 *   skipping an attachment still uploading (MessageItem's isOptimistic).
 */
export function openFileLegacy(ref: FileObjectRef, opts: OpenOptions): boolean {
  const attachment = attachmentOf(ref);
  const download = () => downloadAttachmentById(attachment);

  if (opts.from === "panel") {
    const raise = () => {
      if (startedInObjectWindow(opts)) void raiseMainWindow();
    };
    if (isPreviewableImageAttachment(attachment)) {
      raise();
      useImageLightboxStore.getState().open([attachment], 0);
    } else if (isDocumentPreviewAttachment(attachment)) {
      raise();
      void openDocumentPreview(attachment, { onFallbackDownload: download });
    } else if (isHtmlPreviewAttachment(attachment)) {
      raise();
      void openMediaPreview("html", attachment, { onFallbackDownload: download });
    } else if (isVideoPreviewAttachment(attachment)) {
      raise();
      void openMediaPreview("video", attachment, { onFallbackDownload: download });
    } else if (isAudioPreviewAttachment(attachment)) {
      raise();
      void openMediaPreview("audio", attachment, { onFallbackDownload: download });
    } else {
      // As the Files row: a failed download is swallowed (the row still offers download and jump).
      download().catch(() => {});
    }
    return true;
  }

  const commentContext = ref.hostMessage ? { parentMessage: ref.hostMessage } : undefined;
  if (isPreviewableImageAttachment(attachment)) {
    // No comment contexts: image comments are descoped (cindyz 6/11), as in MessageItem.
    useImageLightboxStore.getState().open([attachment], 0);
  } else if (isHtmlPreviewAttachment(attachment)) {
    void openMediaPreview("html", attachment, { commentContext });
  } else if (isVideoPreviewAttachment(attachment)) {
    void openMediaPreview("video", attachment, { commentContext });
  } else if (isAudioPreviewAttachment(attachment)) {
    void openMediaPreview("audio", attachment, { commentContext, onFallbackDownload: download });
  } else if (isDocumentPreviewAttachment(attachment)) {
    void openDocumentPreview(attachment, { commentContext, onFallbackDownload: download });
  } else {
    void download();
  }
  return true;
}
