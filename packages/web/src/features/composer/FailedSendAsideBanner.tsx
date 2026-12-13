import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";
import Banner from "../../components/ui/Banner";
import type { FailedSendAsideControls } from "./useFailedSendAside";

// A send that failed after the user had already typed the next message in the
// box (#triage:#791). Its text is kept aside here instead of being merged above
// what was typed since, which made the next Send carry both as one message.
// Put back inserts it as the old merge did; Discard drops it.

const PREVIEW_MAX_CHARS = 80;

/** First ~80 characters of the failed text, on one line. */
function failedSendAsidePreview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > PREVIEW_MAX_CHARS ? `${oneLine.slice(0, PREVIEW_MAX_CHARS).trimEnd()}…` : oneLine;
}

/** Both buttons make the banner go away: a press must not take focus from the text box (see UploadFailureBanner). */
function keepFocusOnButtonPress(event: MouseEvent<HTMLDivElement>) {
  if (event.target instanceof Element && event.target.closest("button")) event.preventDefault();
}

/** Renders nothing while no failed send is kept aside. */
export function FailedSendAsideBanner({ aside }: { aside: FailedSendAsideControls | null }) {
  const { formatMessage } = useIntl();
  if (!aside) return null;
  return (
    <Banner
      intent="warning"
      density="sm"
      role="alert"
      data-testid="composer-failed-send-aside"
      onMouseDown={keepFocusOnButtonPress}
      actions={(
        <>
          <Button type="button" size="md" variant="ghost" onClick={aside.discard}>
            {formatMessage({ id: "message.composer.failedSendAsideDiscard" })}
          </Button>
          <Button type="button" size="md" variant="default" onClick={aside.putBack}>
            {formatMessage({ id: "message.composer.failedSendAsidePutBack" })}
          </Button>
        </>
      )}
    >
      <span className="block break-words">
        {formatMessage({ id: "message.composer.failedSendAside" }, { preview: failedSendAsidePreview(aside.text) })}
        {aside.fileCount > 0 ? formatMessage({ id: "message.composer.failedSendAsideFiles" }, { count: aside.fileCount }) : null}
      </span>
    </Banner>
  );
}
