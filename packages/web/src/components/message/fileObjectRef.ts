import type { Message, MessageAttachment } from "../../store/messageStore";
import type { FileObjectRef } from "../../workspace/openObject";

/**
 * An attachment as openObject's file ref (#proj-workspace:#487): what the click has, the file and, from a message,
 * the message it is attached to (its comments' context).
 */
export function fileObjectRef(
  attachment: Pick<MessageAttachment, "id" | "filename" | "mimeType" | "sizeBytes" | "width" | "height" | "thumbnailUrl" | "hasThumbnail">,
  hostMessage?: Pick<Message, "id" | "channelId" | "senderId" | "senderType">,
): FileObjectRef {
  return {
    kind: "file",
    fileId: attachment.id,
    file: {
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      width: attachment.width ?? null,
      height: attachment.height ?? null,
      thumbnailUrl: attachment.thumbnailUrl ?? null,
      ...(attachment.hasThumbnail ? { hasThumbnail: true } : {}),
    },
    ...(hostMessage ? { hostMessage: { id: hostMessage.id, channelId: hostMessage.channelId, senderId: hostMessage.senderId, senderType: hostMessage.senderType } } : {}),
  };
}
