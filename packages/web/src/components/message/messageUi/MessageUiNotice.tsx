import { useIntl } from "react-intl";
import { Text, helperText } from "@botiverse/raft-ui";

/**
 * The one line under a message's text where its generated view isn't drawn:
 * `unsupported`, a view stored by a newer Raft than this page (a reload gets
 * the code that draws it); `failed`, a view that broke while drawing. The
 * text above it is the whole message either way.
 */
export function MessageUiNotice({ kind }: { kind: "unsupported" | "failed" }) {
  const { formatMessage } = useIntl();
  return (
    <Text.Sans variant="muted" size="caption" className="mt-1 block" data-message-ui-notice={kind}>
      {kind === "unsupported"
        ? helperText(formatMessage({ id: "message.messageUi.unsupported" }), { why: "recovery", about: "generated view" })
        : helperText(formatMessage({ id: "message.messageUi.failed" }), { why: "consequence", about: "generated view" })}
    </Text.Sans>
  );
}
