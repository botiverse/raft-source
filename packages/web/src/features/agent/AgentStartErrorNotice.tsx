import { Button, PanelNotice, PanelNoticeActions, PanelNoticeContent } from "@botiverse/raft-ui";
import { TriangleAlert, X } from "lucide-react";
import { useIntl } from "react-intl";

/**
 * Why the agent's Start (or Stop) was refused, under the profile's head until
 * it is closed or a Start goes through.
 *
 * #triage:#710 group C (Kirby): the same raft-ui PanelNotice as the other
 * runtime errors in that place, with the whole reason wrapping in
 * PanelNoticeContent, so it can be read on a phone (it used to be one
 * truncated line with the rest only on hover). PanelNotice's "two lines at
 * most" is for our own sentence; a reason the system gives is shown whole.
 * Closed by a small icon Button named "Close".
 */
export function AgentStartErrorNotice({ message, onClose }: { message: string; onClose: () => void }) {
  const { formatMessage } = useIntl();
  return (
    // A refusal just now is news: announced politely, as the Banner did.
    <PanelNotice role="status" data-testid="agent-start-error">
      {/* The intent's icon leads the text, on its first line (Banner › Inside a panel). */}
      <TriangleAlert aria-hidden className="size-4" />
      <PanelNoticeContent className="break-words">{message}</PanelNoticeContent>
      <PanelNoticeActions>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={formatMessage({ id: "common.close" })}>
          <X aria-hidden />
        </Button>
      </PanelNoticeActions>
    </PanelNotice>
  );
}
