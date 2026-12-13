import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Check } from "lucide-react";
import { Button, InboxItemActions } from "@botiverse/raft-ui";
import Tooltip from "../../components/ui/Tooltip";
import { TOUCH_DONE_ACTIONS_CLASS } from "./inboxRowShared";
import { trackActivityAction } from "../../analytics/entries";

/**
 * A row's Mark as Done, last in InboxItemContent. With a mouse it is revealed
 * on hover, ghost, on the row's hover fill. On a touch screen (`pointer:
 * coarse`), at any width, the row has no button at rest: Done is the left
 * swipe and the press-and-hold menu's item, and this one stays for screen
 * readers and keyboards, visually hidden (artin, #proj-mobile:#481; the web
 * follows, raft-design patterns/lists.md). CSS picks between the two, as
 * raft-ui's compositions do, so nothing flashes while a media query settles;
 * only the shown one is in the tab order and the accessibility tree. The row's
 * content gives up the room raft-ui keeps for a resting button on a touch
 * screen (TOUCH_NO_DONE_ROOM_CLASS), so its time ends on the content's edge.
 *
 * Every variant records activity_action_selected done, row_button (activity_mark records the outcome).
 */
export function InboxRowDone({ label, describedBy, onDone }: {
  /** Named after its row ("Mark #launch-week as Done", raft-design #777); the tooltip keeps the action's name. */
  label: string;
  describedBy?: string;
  onDone: () => void;
}) {
  const { formatMessage } = useIntl();
  const tooltip = formatMessage({ id: "thread.row.markAsDone" });
  const handleDone = useCallback(() => {
    trackActivityAction("done", "row_button");
    onDone();
  }, [onDone]);
  return (
    <>
      <InboxItemActions reveal="hover" className="pointer-coarse:hidden" data-testid="conversation-card-actions">
        <Tooltip content={tooltip}>
          <Button variant="ghost" size="icon-md" className="md:pointer-fine:size-(--bar-button-size) md:pointer-fine:rounded-(--bar-button-radius)" type="button" onClick={handleDone} aria-label={label} aria-describedby={describedBy} data-testid="inbox-row-done">
            <Check aria-hidden />
          </Button>
        </Tooltip>
      </InboxItemActions>
      <InboxItemActions className={TOUCH_DONE_ACTIONS_CLASS} data-testid="conversation-card-actions-touch">
        <Tooltip content={tooltip}>
          <Button variant="outline" size="icon-md" type="button" onClick={handleDone} aria-label={label} aria-describedby={describedBy} data-testid="inbox-row-done-touch">
            <Check aria-hidden />
          </Button>
        </Tooltip>
      </InboxItemActions>
    </>
  );
}
