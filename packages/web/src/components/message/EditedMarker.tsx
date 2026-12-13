import { useIntl } from "react-intl";
import { MessageItemMeta } from "@botiverse/raft-ui";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import Tooltip from "../ui/Tooltip";

/** A tap on a phone opens it (the marker exists to explain); module scope so the prop is stable. */
const OPEN_ON_TAP = { openOnTap: true } as const;
const MARKER_BUTTON = <button type="button" />;

/**
 * "(edited)" after a message's time (#proj-chat:#55, design 2b). Pointing at
 * it, or a tap on a phone, shows when: "Edited {time}". No edit history is
 * shown to anyone. A chip-radius trigger with the standard focus ring; a
 * little extra start margin keeps the ring off the time.
 */
export function EditedMarker({ editedAt, messageId, className }: { editedAt: string; messageId: string; className?: string }) {
  const { formatMessage } = useIntl();
  const { formatMediumDateTime } = useTimeFormatter();
  return (
    <Tooltip
      content={formatMessage({ id: "message.edited.at" }, { time: formatMediumDateTime(editedAt) })}
      triggerProps={OPEN_ON_TAP}
    >
      <MessageItemMeta
        render={MARKER_BUTTON}
        className={`ms-0.5 shrink-0 cursor-default rounded-chip px-0.5 outline-none focus-visible:shadow-focus ${className ?? ""}`.trim()}
        data-testid={`message-edited-${messageId}`}
      >
        {formatMessage({ id: "message.edited.marker" })}
      </MessageItemMeta>
    </Tooltip>
  );
}
