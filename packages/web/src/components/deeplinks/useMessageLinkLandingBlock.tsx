import type { ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { isThreadMismatch } from "../../utils/messageLinkLanding";
import { conversationPathOf, landedMessageLink, serverPathOf } from "./deepLinksFlag";
import MessageLinkUnavailable from "./MessageLinkUnavailable";
import ReportShown from "./ReportShown";
import { reportMessageNotFound } from "../../utils/messageNotFoundTrace";

/** "Message not found" with no request behind it, reported once shown (slock.message_not_found, bug #555). */
const reportLocalMiss = () => reportMessageNotFound({ surface: "link_landing_local", messageId: null, shown: true, trigger: "external_link" });
function LocalMissUnavailable({ backTo }: { backTo: string }) {
  return (
    <>
      <ReportShown onShown={reportLocalMiss} />
      <MessageLinkUnavailable backTo={backTo} />
    </>
  );
}

/**
 * Deep links v1 (item d): what a message link this page landed on shows
 * instead of the conversation, or null to show the conversation. A `thread`
 * naming another conversation rejects the whole link; a conversation that
 * can't be read shows the same "Message not found" as a missing message.
 */
export function useMessageLinkLandingBlock(channelId: string, conversationMissing: boolean): ReactNode | null {
  const location = useLocation();
  const landed = landedMessageLink(location.pathname, location.search);
  const target = landed?.channelId === channelId ? landed : null;
  if (!target) return null;
  if (isThreadMismatch(target)) return <LocalMissUnavailable backTo={conversationPathOf(target)} />;
  if (conversationMissing) return <LocalMissUnavailable backTo={serverPathOf(target)} />;
  return null;
}
