import { useCallback, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Sparkles } from "lucide-react";
import {
  Button,
  CodeBlock,
  CodeBlockBody,
  CodeBlockPre,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  MessageEmbed,
  MessageEmbedContent,
  messageCard,
} from "@botiverse/raft-ui";

/**
 * Raft's frame around a generated view (DS Cards in messages: only what sits
 * outside the content box is certainly Raft's). The head is a host line: a
 * full-width band above the view's box, never inside it, saying that an agent
 * generated what is below and which agent, from what Raft stores for the
 * message, with the way to read the view's source. The view is drawn in
 * `children`, in a box of its own that clips what it paints (Sprout's content
 * box), so nothing in a view can restyle, cover or move this line; a
 * look-alike drawn by a view stops short of the frame's border.
 */
export function MessageUiFrame({ agentName, source, children }: { agentName: string; source: string; children: ReactNode }) {
  const { formatMessage } = useIntl();
  const [sourceOpen, setSourceOpen] = useState(false);
  const openSource = useCallback(() => setSourceOpen(true), []);
  const card = messageCard();
  return (
    <MessageEmbed
      size="content"
      className="my-1"
      role="group"
      aria-label={formatMessage({ id: "message.messageUi.frame.description" }, { agent: agentName })}
      data-message-ui-frame=""
    >
      <div className={card.source()} data-message-ui-frame-label="">
        <span className={card.sourceIcon()}><Sparkles aria-hidden="true" /></span>
        <span className={card.sourceName()}>{formatMessage({ id: "message.messageUi.frame.label" })}</span>
        <span className={card.sourceHost()}>
          <span className={card.sourceHostText()}>
            {formatMessage({ id: "message.messageUi.frame.by" }, { agent: <bdi key="agent">{agentName}</bdi> })}
          </span>
        </span>
        <Button variant="ghost" size="compact" className="ms-auto shrink-0" onClick={openSource} data-message-ui-view-source="">
          {formatMessage({ id: "message.messageUi.viewSource" })}
        </Button>
      </div>
      <MessageEmbedContent>{children}</MessageEmbedContent>
      {sourceOpen ? (
        <Dialog open onOpenChange={setSourceOpen}>
          <DialogContent size="lg" data-message-ui-source-dialog="">
            <DialogHeader>
              <DialogTitle>{formatMessage({ id: "message.messageUi.source.title" }, { agent: agentName })}</DialogTitle>
              <DialogClose />
            </DialogHeader>
            <DialogBody>
              <CodeBlock className="flex min-w-0 max-w-full flex-col">
                <CodeBlockBody>
                  <CodeBlockPre className="whitespace-pre-wrap wrap-break-word" aria-label={formatMessage({ id: "message.messageUi.source.label" })}>
                    {source}
                  </CodeBlockPre>
                </CodeBlockBody>
              </CodeBlock>
            </DialogBody>
          </DialogContent>
        </Dialog>
      ) : null}
    </MessageEmbed>
  );
}
