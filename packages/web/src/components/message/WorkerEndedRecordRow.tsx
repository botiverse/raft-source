import { useState } from "react";
import {
  SystemMessageGroup,
  SystemMessageGroupChevron,
  SystemMessageGroupDisclosure,
  SystemMessageGroupHeader,
  SystemMessageGroupPanel,
  SystemMessageGroupSummary,
  Text,
} from "@botiverse/raft-ui";

/**
 * Worker observability (step 4; Kirby, Tenny 2026-11-25): a Worker's ended
 * record in its task conversation is an event row, not a chat message: its
 * time and the server's text (Sage's sentence, stored in English in v1, an
 * `@name` in it plain text) on one line, which a click opens to the whole text
 * (the note can run to 500 characters; a phone has no hover to read the
 * title). The disclosure is SystemMessageGroup's. No timeline link in v1: the
 * record names no launch.
 */
export function WorkerEndedRecordRow({ id, time, content }: { id: string; time: string; content: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div id={id} data-testid="worker-ended-record">
      <SystemMessageGroup open={open} onOpenChange={setOpen}>
        <SystemMessageGroupHeader>
          <SystemMessageGroupDisclosure title={content} data-testid="worker-ended-record-toggle">
            <SystemMessageGroupSummary><span className="me-2">{time}</span>{content}</SystemMessageGroupSummary>
            <SystemMessageGroupChevron />
          </SystemMessageGroupDisclosure>
        </SystemMessageGroupHeader>
        <SystemMessageGroupPanel data-testid="worker-ended-record-text">
          <Text.Mono size="meta" variant="note" className="block whitespace-pre-wrap break-words rounded-control bg-fill-subtle px-3 py-2">{content}</Text.Mono>
        </SystemMessageGroupPanel>
      </SystemMessageGroup>
    </div>
  );
}
