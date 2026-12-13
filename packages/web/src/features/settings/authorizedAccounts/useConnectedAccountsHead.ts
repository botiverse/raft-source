import { helperText } from "@botiverse/raft-ui";
import type { HelperText } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { useServerStore } from "../../../store/serverStore";

/** Connected accounts' heading and helper line: its section's, and its placeholder's while the accounts load. */
export function useConnectedAccountsHead(): { title: string; description: HelperText } {
  const { formatMessage } = useIntl();
  const serverName = useServerStore((s) => s.current?.name ?? "");
  return {
    title: formatMessage({ id: "settings.authorizedAccounts.mine.title" }),
    description: helperText(formatMessage({ id: "settings.authorizedAccounts.mine.description" }, { serverName }), { why: "consequence", about: "authorized account" }),
  };
}
