import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import type { ActionCardMetadata } from "@botiverse/raft-shared";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { useServerStore } from "../../store/serverStore";

/** U+2060: no line break between the name and its time. */
const WORD_JOINER = "\u2060";

/**
 * "Declined by <name> · <time>" (an invite card), or "Closed by <name> · <time>"
 * (any other card a person closed without pressing it), drawn as the done line
 * is (CommittedByLine): the name as this viewer knows them. In a narrow window
 * the line wraps before the name and keeps "<name> · <time>" together, as a
 * question card's record line does (QuestionCardRecordLine): a word joiner
 * before the time, the time itself unbroken.
 */
export function ActionCardClosedByLine({ metadata, declined = false }: { metadata: ActionCardMetadata; declined?: boolean }) {
  const { formatMessage } = useIntl();
  const { formatMessageTime } = useTimeFormatter();
  const closedById = metadata.closedBy?.userId.toLowerCase() ?? null;
  const closer = useServerStore((state) => (closedById ? state.members.find((member) => member.userId.toLowerCase() === closedById) : undefined));
  const name = closer?.displayName || closer?.name || metadata.closedBy?.handle || formatMessage({ id: "actionCard.person.someone" });
  const closedTime = metadata.closedAt ? formatMessageTime(metadata.closedAt) : "";
  const bold = (c: ReactNode) => <span key="n" className="font-semibold text-foreground">{c}</span>;
  return (
    <>
      {declined
        ? formatMessage({ id: "actionCard.inviteExternal.declinedBy" }, { user: name, n: bold })
        : formatMessage({ id: "actionCard.closedBy" }, { user: name, n: bold })}
      {closedTime ? (
        <>
          {WORD_JOINER}
          <time dateTime={metadata.closedAt ?? undefined} className="whitespace-nowrap font-mono text-mono-meta before:mx-1 before:content-['·']">
            {closedTime}
          </time>
        </>
      ) : null}
    </>
  );
}
