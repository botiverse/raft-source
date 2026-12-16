import { MessageUiBody } from "../src/components/message/messageUi/MessageUiBody";
import { MESSAGE_UI_CASE_VIEW } from "./messageUiCaseView";

// A message with a generated view (docs/contracts/message-gen-ui.md), light
// and dark: the message's text, then Raft's frame (who generated the view,
// View source) around the view as it is first painted, from the stored
// snapshot with no sandbox: a line chart of three series drawn by Raft's
// <Chart>, the view's own button and a link. The real MessageUiBody (`?case=…`).

export const MESSAGE_UI_CASE_IDS = [
  "components.message-ui.view",
  "components.message-ui.view.dark",
] as const;

export function MessageUiCase({ caseId }: { caseId: string }) {
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="flex flex-col gap-4 p-4" style={{ width: 640 }}>
        <div className="flex min-w-0 gap-3">
          <div className="size-9 shrink-0 rounded-full bg-fill-muted" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold">Nova</div>
            <p className="m-0 text-sm">Signups grew on every platform over the last six weeks; web is up 58%.</p>
            <MessageUiBody messageId="message-ui-case" metadata={MESSAGE_UI_CASE_VIEW} agentName="Nova" viewerId="viewer-1" />
          </div>
        </div>
      </div>
    </main>
  );
}
