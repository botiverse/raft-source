import { useCallback } from "react";
import { useIntl } from "react-intl";
import { useTimeFormatter } from "../../../hooks/useTimeFormatter";
import { useServerStore } from "../../../store/serverStore";
import type { ServerMember } from "../../../store/serverStore";

/**
 * Feishu's statement line on a connection: who confirmed "Read all messages in associated group chat", and when.
 * `short`: under a title that already names the permission ("Confirmed by Mia on Nov 28"; Kirby).
 */
export function useStatementLine({ short = false }: { short?: boolean } = {}) {
  const { formatMessage } = useIntl();
  const { formatCompactDate } = useTimeFormatter();
  const members = useServerStore((state) => state.members);
  return useCallback((statement: { byUserId: string; at: string }) => {
    const member: ServerMember | undefined = members.find((entry) => entry.userId === statement.byUserId);
    const who = member ? member.displayName || member.name : formatMessage({ id: "settings.imBridges.someone" });
    return formatMessage(
      { id: short ? "settings.imBridges.statement.confirmedByShort" : "settings.imBridges.statement.confirmedBy" },
      { who, date: formatCompactDate(statement.at) },
    );
  }, [formatCompactDate, formatMessage, members, short]);
}
