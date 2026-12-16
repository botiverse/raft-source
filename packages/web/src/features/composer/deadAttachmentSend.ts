import type { ApiErrorResponse } from "../../utils/apiErrorResponse";

// Send refusals that mean an uploaded attachment id can never be linked again
// (server attachmentLinkingService). Re-sending the same ids fails forever; the
// file has to be uploaded again for a new id.
const DEAD_ATTACHMENT_CODES: ReadonlySet<string> = new Set([
  "attachment_not_found",
  "attachment_already_linked",
  "attachment_not_linked",
  "attachment_expired",
  "attachment_canceled",
]);

export function isDeadAttachmentSendError(response: ApiErrorResponse | undefined): boolean {
  return response?.code !== undefined && DEAD_ATTACHMENT_CODES.has(response.code);
}
