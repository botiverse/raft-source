// The action row of a card that waits on someone else, for every reader who
// isn't that person (raft-design cards-in-messages.md, Phases;
// message-action-card.md, Waiting on someone; #proj-raft-ui:#338, artin's B):
// the header's status says only Waiting, and here, where this reader has no
// buttons, the row says whom it waits on: "Waiting on Wendy to answer". The
// name opens the person as a card's names do (ActionCardEntityChip). A long
// name had squeezed the title when the status carried it (about 92px at 390).
// Every card that waits on one person (a question, a request card, a connect
// card asking for someone's account) draws this row, so they all say it alike.
// The row breaks only between words (keep-all): in Chinese and Japanese a
// browser may otherwise break inside 回答 after a long name, leaving 答 alone
// on the next line (sindresorhus, mobile #6237 shots). A long name with no
// space still breaks where it must (wrap-anywhere), so nothing overflows.

import { useIntl } from "react-intl";
import type { ActionCardSpecEntityRef } from "@botiverse/raft-shared";
import { MessageActionCardActions, MessageActionCardActionsNote, helperText } from "@botiverse/raft-ui";
import { ActionCardEntityChip } from "./ActionCardEntityRef";

/** "Waiting on {name} to answer" as the card's action row: `person`, whom it waits on, its fallback the name as the viewer knows them. */
export function ActionCardWaitingOnRow({ person: personRef }: { person: ActionCardSpecEntityRef }) {
  const { formatMessage } = useIntl();
  const person = <ActionCardEntityChip key="person" entityRef={personRef} />;
  return (
    <MessageActionCardActions data-action-card-waiting-on="">
      <MessageActionCardActionsNote className="break-keep wrap-anywhere">
        {helperText(formatMessage({ id: "actionCard.question.waiting" }, { person }), { why: "audience", about: "action card" })}
      </MessageActionCardActionsNote>
    </MessageActionCardActions>
  );
}
