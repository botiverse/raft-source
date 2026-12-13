import type { UploadLimitEntry } from "../../analytics/paywall";
import type { NotAttachedReason } from "../../utils/attachmentLimitPresentation";
import type { DirectAttachmentUploadSession } from "../../utils/directAttachmentUpload";

export interface PendingFile {
  id: string;
  file: File;
  preview: string | null; // object URL for image preview
  previewWidth?: number;
  previewHeight?: number;
  /** The browser decoded `preview` (see readLocalImageDimensions). */
  previewDecoded?: boolean;
  /** Preview sources an <img> failed to load; never shown again. */
  failedPreviewSrcs?: readonly string[];
  /** Server-generated raster thumbnail from the upload response (HEIC → WebP). */
  serverThumbnailUrl?: string | null;
  uploadStatus: "validating" | "queued" | "uploading" | "ready" | "error";
  uploadProgress: number;
  uploadClientRequestId: string;
  directUploadSession?: DirectAttachmentUploadSession;
  attachmentId?: string;
  uploadError?: string;
  uploadCanRetry?: boolean;
  /**
   * Picked but not attached, for a reason no plan changes (over every plan's
   * ceiling, too many, empty, the ceiling unknown): it stays in the row as a
   * failed file that says why until it is removed. Never uploaded. One whose
   * ceiling couldn't be checked can be checked again (`entry`: how it was
   * picked, for what that check records).
   */
  notAttached?: { reason: NotAttachedReason; maxBytes: number | null; entry: UploadLimitEntry };
  /**
   * A "validating" file being checked again after its ceiling couldn't be
   * checked (`entry`: how it was picked). A check cut short (channel switch,
   * unmount) puts it back "Not checked", with Retry, not failed for good.
   */
  recheckOf?: UploadLimitEntry;
}
export interface AttachmentUploadResponse {
  attachments: Array<{ id: string; thumbnailUrl?: string | null }>;
}
