import { memo } from "react";
import { useIntl } from "react-intl";
import { Badge, Status } from "@botiverse/raft-ui";

/**
 * "Needs your answer" / "2 need your answer" (待你回答, #raft-architecture:#65):
 * cards in a thread, task or conversation still waiting on the reader, from
 * Activity's To answer list (store/toAnswerWaiting). A status tag in the
 * information colour (pink is unread), with the square status light; nothing
 * at 0, so it goes the moment the last card ends.
 */
export const WaitingOnYouTag = memo(function WaitingOnYouTag({ count, id, className, "data-testid": testId = "waiting-on-you-tag" }: {
  count: number;
  /** For a row trigger's aria-labelledby: the row's name then says it. */
  id?: string;
  className?: string;
  "data-testid"?: string;
}) {
  const { formatMessage } = useIntl();
  if (count <= 0) return null;
  return (
    <Badge id={id} appearance="soft" variant="information" className={className} data-testid={testId} data-count={count}>
      <Status variant="information" size="sm" aria-hidden />
      {formatMessage({ id: "thread.toAnswer.waitingTag" }, { count })}
    </Badge>
  );
});
