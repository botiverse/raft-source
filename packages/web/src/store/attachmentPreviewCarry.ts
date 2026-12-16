import type { MessageAttachment } from "./messageStore";

/**
 * A later copy of a message (the send's HTTP answer after its socket echo, a
 * `message:updated` when the thumbnail is made) never carries the sender's
 * local blob preview: keep it, and the size it was decoded at, so a sent image
 * stays an image instead of falling back to a file card while a server URL is
 * fetched (#triage:#855).
 */
export function keepLocalAttachmentPreviews(
  existing: readonly MessageAttachment[],
  incoming: MessageAttachment[],
): MessageAttachment[] {
  let changed = false;
  const next = incoming.map((attachment) => {
    const known = existing.find((candidate) => candidate.id === attachment.id);
    if (!known?.localPreviewUrl || attachment.localPreviewUrl) return attachment;
    changed = true;
    return {
      ...attachment,
      localPreviewUrl: known.localPreviewUrl,
      width: attachment.width ?? known.width ?? null,
      height: attachment.height ?? known.height ?? null,
    };
  });
  return changed ? next : incoming;
}
