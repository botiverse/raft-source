import { Suspense } from "react";
import type { ComponentProps } from "react";
import { Play } from "lucide-react";
import { MessageVideoPreview, MessageVideoPreviewFallback } from "@botiverse/raft-ui";
import { deferredPanel } from "../../../boot/deferredUi";
import type { InlineVideoAttachmentCard as InlineVideoAttachmentCardComponent } from "./InlineVideoAttachmentCard";

type InlineVideoAttachmentCardProps = ComponentProps<typeof InlineVideoAttachmentCardComponent>;

const DeferredInlineVideoAttachmentCardContent = deferredPanel<InlineVideoAttachmentCardProps>(() =>
  import("./InlineVideoAttachmentCard").then((m) => ({ default: m.InlineVideoAttachmentCard })),
);

/**
 * Fallback while the deferred `InlineVideoAttachmentCard` chunk loads: renders
 * the real `MessageVideoPreview` box and `Play` icon from `@botiverse/raft-ui`
 * (identical `aspect-video`, max-width, border, radius, and pre-load play icon)
 * so the message list never shifts or flashes a spinner when the chunk arrives.
 * Exported for tests.
 */
export function InlineVideoAttachmentCardLoadingPlaceholder({
  attachmentId,
}: {
  attachmentId: string;
}) {
  return (
    <MessageVideoPreview
      aria-hidden="true"
      data-testid="inline-video-attachment-loading"
      data-attachment-id={attachmentId}
      data-select-screenshot-transient-state="true"
    >
      <MessageVideoPreviewFallback>
        <Play size={32} />
      </MessageVideoPreviewFallback>
    </MessageVideoPreview>
  );
}

/**
 * Inline video card for a message attachment, kept out of the initial boot
 * download (`boot/deferredUi`) so `@botiverse/raft-ui/wip` video controls and
 * `@base-ui/react/slider` only load when needed or prefetched after first paint.
 */
export function InlineVideoAttachmentCard(props: InlineVideoAttachmentCardProps) {
  return (
    <Suspense fallback={<InlineVideoAttachmentCardLoadingPlaceholder attachmentId={props.attachment.id} />}>
      <DeferredInlineVideoAttachmentCardContent {...props} />
    </Suspense>
  );
}
