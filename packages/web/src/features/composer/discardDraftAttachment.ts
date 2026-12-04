import type { IntlShape } from "react-intl";
import api from "../../api/client";
import { notifyAttachmentUploadChanged } from "../../store/attachmentUploadEvents";
import { resolveAttachmentUploadLimits } from "../../utils/attachmentUploadLimit";
import { cancelAttachmentUploadSession } from "../../utils/directAttachmentUpload";
import type { PendingFile } from "./composerTypes";

export async function discardDraftAttachment(
  removed: PendingFile,
  channelId: string,
  discardsInFlight: Set<string>,
  updateDraft: (update: (files: PendingFile[]) => PendingFile[]) => void,
  formatMessage: IntlShape["formatMessage"],
): Promise<boolean> {
  const pendingId = removed.id;
  if (removed.attachmentId) {
    // Keep the ID and block Send while removal is unresolved. Remove retries this
    // same reservation, including when the first response was lost after commit.
    const showRemoval = (message: string) => updateDraft(files => files.map(file => file.id === pendingId
      ? { ...file, uploadStatus: "error", uploadError: message, uploadProgress: 0, uploadCanRetry: false }
      : file));
    discardsInFlight.add(pendingId);
    showRemoval(formatMessage({ id: "message.composer.removingDraftAttachment" }));
    try {
      await api.delete(`/attachments/${removed.attachmentId}/draft`, { timeout: 15_000 });
    } catch (err) {
      const response = (err as { response?: { status: number; data?: { code?: string } } } | null)?.response;
      const alreadyGone = response?.status === 404 && response.data?.code === "attachment_not_found";
      const alreadySent = response?.status === 409 && response.data?.code === "attachment_already_consumed";
      if (!alreadyGone && !alreadySent) {
        showRemoval(formatMessage({ id: "message.composer.discardAttachmentFailed" }));
        return false;
      }
    } finally {
      discardsInFlight.delete(pendingId);
    }
    void resolveAttachmentUploadLimits();
  } else if (removed.directUploadSession) {
    const { uploadId } = removed.directUploadSession;
    void cancelAttachmentUploadSession(api, uploadId)
      .then(() => notifyAttachmentUploadChanged({ channelId, uploadId, kind: "canceled" }))
      .catch(() => undefined);
  }
  if (removed.preview) URL.revokeObjectURL(removed.preview);
  return true;
}
