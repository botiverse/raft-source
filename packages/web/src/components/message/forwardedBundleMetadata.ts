export interface ForwardedBundleAttachmentSnapshot {
  id?: string;
  filename: string;
  mimeType?: string | null;
  sizeBytes?: number;
  width?: number | null;
  height?: number | null;
}

export interface ForwardedBundleSenderSnapshot {
  type?: "user" | "agent" | string;
  id?: string;
  name?: string;
  uniqueName?: string;
}

export interface ForwardedBundleTargetSnapshot {
  id: string | null;
  type?: string;
  label: string;
  labelVisibility?: "public" | "restricted" | string;
}

export interface ForwardedBundleItem {
  index?: number;
  sourceMessageSeq?: number | null;
  sourceIsThreadParent?: boolean;
  sourceTargetId?: string | null;
  sourceThreadId?: string | null;
  parentChannelId?: string | null;
  /** A task discussion's source (public sources only): the task, its number and title. */
  sourceTaskId?: string | null;
  sourceTaskNumber?: number | null;
  sourceTaskTitle?: string | null;
  sourceMessageId?: string | null;
  sourceAuthorSnapshot?: ForwardedBundleSenderSnapshot;
  sourceCreatedAt?: string;
  sourceTargetSnapshot?: ForwardedBundleTargetSnapshot;
  contentSnapshot: string;
  attachmentSnapshots?: ForwardedBundleAttachmentSnapshot[];
  attachmentPolicy?: "excluded" | string;
  provenanceState?: "available" | "original_unavailable" | string;
}

export interface ForwardedBundleMetadata {
  kind: "forwarded-bundle";
  version?: number;
  forwardedItems?: ForwardedBundleItem[];
}

export function isForwardedBundleMetadata(value: unknown): value is ForwardedBundleMetadata {
  return !!value
    && typeof value === "object"
    && (value as { kind?: unknown }).kind === "forwarded-bundle";
}
