import api from "../../api/client";
import { isPrimaryUnavailableError } from "../../api/primaryUnavailable";
import { useMessageStore } from "../../store/messageStore";
import type { Message, MessageMention } from "../../store/messageStore";
import type { FailedSendState } from "../../store/failedSendRows";
import { getApiErrorResponse, refusalSentenceOf } from "../../utils/apiErrorResponse";
import { uploadAttachmentFile } from "../../utils/directAttachmentUpload";
import { postLegacyAttachment } from "../../utils/legacyAttachmentUpload";
import { isDeadAttachmentSendError } from "./deadAttachmentSend";
import { isSendAlreadyEchoed } from "./echoedSend";

/**
 * A send that failed stays in the message list as its optimistic row, marked
 * "Not sent" with Retry and Delete (#customer-support:#276), the way the mobile
 * app and other chat apps show it. The composer is already empty and stays
 * free for the next message. A failure with no row left to mark goes back
 * into the composer instead (markSendFailed returns false): it never vanishes.
 *
 * What Retry sends again is kept here, by the row's id, while the row is in the
 * store: a window reload keeps optimistic rows (store/failedSendRows.ts), a page
 * reload drops them (their files are local blobs). Retry reuses
 * the row's randomId, which the server treats as the send's idempotency key
 * (`idx_messages_user_random_id`): a first send that did land after a timeout
 * is answered with that message, never a second one.
 */
export interface FailedSendFile {
  /** Null once the server said the uploaded id can't be linked: Retry uploads the file again. */
  attachmentId: string | null;
  file: File;
}

export interface FailedSendPayload {
  /** The channel (or thread channel) the row is in and the send went to. */
  channelId: string;
  content: string;
  files: FailedSendFile[];
  asTask: boolean;
  randomId: string;
  mentions: MessageMention[] | undefined;
  /** The composer's onChannelResolved: a first reply's Retry that lands binds its thread or task conversation too. */
  onDelivered?: (channelId: string) => void;
}

const failedSends = new Map<string, FailedSendPayload>();
const retrying = new Set<string>();
let stopWatchingRows: (() => void) | null = null;

/**
 * What Retry needs goes with its row: once the row is gone from the store (its
 * echo or a landed copy replaced it, a reload or a server switch dropped it),
 * so are its files. Watches the store only while a failed send is kept.
 */
function watchFailedRows(): void {
  if (stopWatchingRows) return;
  stopWatchingRows = useMessageStore.subscribe((state, previous) => {
    if (state.channelMessages === previous.channelMessages) return;
    for (const [optimisticId, payload] of failedSends) {
      if (!state.channelMessages[payload.channelId]?.some((row) => row.id === optimisticId)) failedSends.delete(optimisticId);
    }
    if (failedSends.size > 0) return;
    stopWatchingRows?.();
    stopWatchingRows = null;
  });
}

/** The row's "Not sent" state; null: being sent again. */
function setSendFailure(optimisticId: string, channelId: string, sendFailure: FailedSendState | null): void {
  useMessageStore.getState().updateMessage({ id: optimisticId, channelId, sendFailure });
}

/**
 * Keep the row in the list as "Not sent", with what Retry needs. A row the
 * store no longer has is put back from `row` when given and its list is still
 * loaded. False: there is no row to carry "Not sent"; the caller must not let
 * the message vanish (the composer takes it back).
 */
export function markSendFailed(optimisticId: string, payload: FailedSendPayload, err: unknown, row?: Message): boolean {
  const store = useMessageStore.getState();
  const bucket = store.channelMessages[payload.channelId];
  const shown = !!bucket?.some((message) => message.id === optimisticId);
  if (!shown && !(row && bucket)) return false;
  const sendFailure: FailedSendState = {
    reason: failureReason(err),
    ...(isPrimaryUnavailableError(err) ? { unconfirmed: true } : {}),
  };
  failedSends.set(optimisticId, payload);
  watchFailedRows();
  if (shown) setSendFailure(optimisticId, payload.channelId, sendFailure);
  else store.addOptimisticMessage({ ...row!, sendFailure });
  return true;
}

/** The server's own sentence for a refusal; a network failure or a 5xx has none (the row says "Not sent"). */
function failureReason(err: unknown): string | null {
  if (isDeadAttachmentSendError(getApiErrorResponse(err))) return null; // Retry uploads them again.
  return refusalSentenceOf(err) ?? null;
}

/** Ids the server refused as dead lose them: Retry uploads those files again. */
export function dropDeadAttachmentIds(files: FailedSendFile[], err: unknown): FailedSendFile[] {
  const response = getApiErrorResponse(err);
  if (!isDeadAttachmentSendError(response)) return files;
  // The named id when the server's sentence names one, else every one.
  const named = files.filter((file) => file.attachmentId && response?.error?.includes(file.attachmentId));
  const dead = new Set(named.length > 0 ? named : files);
  return files.map((file) => dead.has(file) ? { ...file, attachmentId: null } : file);
}

async function uploadAgain(file: File, channelId: string): Promise<string> {
  return uploadAttachmentFile({
    api,
    file,
    channelId,
    clientRequestId: crypto.randomUUID(),
    legacyUpload: async (legacyFile) => (await postLegacyAttachment({ api, channelId, file: legacyFile, onProgress: () => {} })).id,
  });
}

/**
 * Send the row's content again. On success the store swaps the row for the
 * server's message (by the row's id and randomId: no duplicate); on failure
 * it is "Not sent" again.
 */
export async function retryFailedSend(message: Message): Promise<void> {
  const payload = failedSends.get(message.id);
  if (!payload || retrying.has(message.id)) return;
  retrying.add(message.id);
  setSendFailure(message.id, payload.channelId, null); // Sending again.
  let files = payload.files;
  try {
    files = await Promise.all(files.map(async (file) => file.attachmentId
      ? file
      : { ...file, attachmentId: await uploadAgain(file.file, payload.channelId) }));
    payload.files = files;
    await useMessageStore.getState().sendMessage(
      payload.channelId,
      payload.content,
      files.map((file) => file.attachmentId).filter((id): id is string => Boolean(id)),
      payload.asTask || undefined,
      message.id,
      payload.randomId,
      payload.mentions,
    );
    failedSends.delete(message.id);
    payload.onDelivered?.(payload.channelId);
  } catch (err) {
    if (isSendAlreadyEchoed(payload.channelId, payload.randomId)) {
      // The server has it; only the reply was lost. The echo already replaced the row.
      useMessageStore.getState().removeOptimisticMessage(message.id, payload.channelId);
      failedSends.delete(message.id);
      payload.onDelivered?.(payload.channelId);
      return;
    }
    payload.files = dropDeadAttachmentIds(files, err);
    // The row being sent again is put back if a reload dropped it meanwhile: it never vanishes.
    markSendFailed(message.id, payload, err, { ...message, sendFailure: null });
    console.error("Retry of a failed send failed:", err);
  } finally {
    retrying.delete(message.id);
  }
}

/** Delete: the row was never sent, so it only goes from this page. */
export function deleteFailedSend(message: Pick<Message, "id" | "channelId" | "attachments">): void {
  failedSends.delete(message.id);
  for (const attachment of message.attachments ?? []) {
    const preview = (attachment as { localPreviewUrl?: string | null }).localPreviewUrl;
    if (preview?.startsWith("blob:")) URL.revokeObjectURL(preview);
  }
  useMessageStore.getState().removeOptimisticMessage(message.id, message.channelId);
}

export function __resetFailedSendsForTest(): void {
  failedSends.clear();
  retrying.clear();
  stopWatchingRows?.();
  stopWatchingRows = null;
}

export function __failedSendCountForTest(): number {
  return failedSends.size;
}
