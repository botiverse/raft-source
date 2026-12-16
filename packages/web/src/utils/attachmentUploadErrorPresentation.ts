import type { IntlShape } from "react-intl";

import type { MessageId } from "../i18n/messages";
import { AttachmentUploadClientError } from "./directAttachmentUpload";

// Upload failures that only name one of Raft's own upload steps (session, object
// check, direct upload, saving) tell the reader nothing they can act on: the file
// didn't upload, and the banner offers what can be done with it (Retry when the
// upload can be retried, otherwise remove). So those codes share one sentence;
// the ones that say something the reader can act on keep their own.
const UPLOAD_FAILED: MessageId = "message.composer.uploadError.failed";

const UPLOAD_ERROR_MESSAGE_ID: Record<string, MessageId> = {
  UPLOAD_COMPLETE_FAILED: UPLOAD_FAILED,
  UPLOAD_SESSION_EXPIRED: UPLOAD_FAILED,
  UPLOAD_SESSION_CANCELED: UPLOAD_FAILED,
  UPLOAD_OBJECT_MISMATCH: UPLOAD_FAILED,
  UPLOAD_SESSION_STATUS_FAILED: UPLOAD_FAILED,
  UPLOAD_SESSION_CREATE_FAILED: UPLOAD_FAILED,
  UPLOAD_CAPABILITY_FAILED: UPLOAD_FAILED,
  UPLOAD_INVALID_REQUEST: "message.composer.uploadError.empty",
  UPLOAD_TOO_LARGE: "message.composer.uploadError.tooLarge",
  UPLOAD_OBJECT_PUT_UNCERTAIN: UPLOAD_FAILED,
  UPLOAD_OBJECT_PUT_FAILED: UPLOAD_FAILED,
  UPLOAD_STALLED: "message.composer.uploadError.stalled",
};

const SERVER_UPLOAD_ERROR_MESSAGE_ID: Record<string, MessageId> = {
  "Attachment storage timed out": UPLOAD_FAILED,
};

// A multipart upload's answer by its errorCode, ahead of its English `error`.
const SERVER_UPLOAD_ERROR_CODE_MESSAGE_ID: Record<string, MessageId> = {
  // 503: the server's upload spool is full for now; Retry works in a minute.
  ATTACHMENT_UPLOAD_BUSY: "message.composer.uploadError.busy",
};

export function formatAttachmentUploadClientError(
  error: AttachmentUploadClientError,
  formatMessage: IntlShape["formatMessage"],
): string {
  const id = UPLOAD_ERROR_MESSAGE_ID[error.code];
  if (id) return formatMessage({ id });
  return error.message;
}

export function formatAttachmentUploadServerError(
  error: string,
  formatMessage: IntlShape["formatMessage"],
): string {
  const id = SERVER_UPLOAD_ERROR_MESSAGE_ID[error];
  return id ? formatMessage({ id }) : error;
}

/** The composer's text for a failed upload; anything unrecognised (a network error) gets the generic retry hint. */
export function formatComposerUploadError(
  error: unknown,
  formatMessage: IntlShape["formatMessage"],
): string {
  if (error instanceof AttachmentUploadClientError) return formatAttachmentUploadClientError(error, formatMessage);
  const data = (error as { response?: { data?: { error?: unknown; errorCode?: unknown } } } | null)?.response?.data;
  const codeId = typeof data?.errorCode === "string" ? SERVER_UPLOAD_ERROR_CODE_MESSAGE_ID[data.errorCode] : undefined;
  if (codeId) return formatMessage({ id: codeId });
  const responseError = data?.error;
  if (typeof responseError === "string") return formatAttachmentUploadServerError(responseError, formatMessage);
  return formatMessage({ id: "message.composer.uploadRetryHint" });
}
