import { StrictMode, useCallback, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import ReactDOM from "react-dom/client";
import { Dialog, DialogContent, DialogTitle } from "@botiverse/raft-ui";
import { capturePointAnchor } from "../../src/components/ui/popupAnchor";
import { SearchChannelContextMenu } from "../../src/features/search/SearchChannelContextMenu";
import type { SearchEntityResult } from "../../src/features/search/searchEntities";
import type { SearchChannelContextMenuState } from "../../src/features/search/useSearchResultActions";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// A context menu whose owner closes it with a DismissBackdrop (the message menu's pattern; here the search page's
// channel menu, SearchChannelContextMenu), opened by a right click on a row inside a raft-ui Dialog (the task dialog's
// conversation) or, with ?dialog=0, on the page. Base UI puts the menu inside the dialog's portal node; the backdrop
// must go there too, before it, or it covers the menu (same z layer, later in the DOM) and no item can be hovered or
// clicked. Driven by visual-testing/tests/dialogContextMenuHitTest.spec.ts. Choosing Open sets
// <html data-menu-opened>, a close sets <html data-menu-closed>; <html data-case-ready> once the row is on screen.
const params = new URLSearchParams(window.location.search);
const IN_DIALOG = params.get("dialog") !== "0";

const RESULT: SearchEntityResult = {
  key: "channel:ch-1", type: "channel", title: "general", subtitle: { kind: "channel" }, channelId: "ch-1",
  channelType: "channel", machineId: null, agentId: null, userId: null, archivedAt: null,
};

function markOpened() {
  document.documentElement.setAttribute("data-menu-opened", "");
}

function Row() {
  const [menu, setMenu] = useState<SearchChannelContextMenuState | null>(null);
  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setMenu({ result: RESULT, anchor: capturePointAnchor(event.clientX, event.clientY, event.currentTarget) });
  }, []);
  const handleClose = useCallback(() => {
    setMenu(null);
    document.documentElement.setAttribute("data-menu-closed", "");
  }, []);
  return (
    <>
      <div data-testid="case-row" className="rounded-md border border-line p-6" onContextMenu={handleContextMenu}>
        general
      </div>
      {menu && <SearchChannelContextMenu menu={menu} onClose={handleClose} onOpen={markOpened} />}
    </>
  );
}

function recordDialogClose(open: boolean) {
  if (!open) document.documentElement.dataset.dialogClosed = "1";
}

function Surface({ children }: { children: ReactNode }) {
  if (!IN_DIALOG) return <div className="p-8">{children}</div>;
  return (
    // Closing the dialog is recorded, so the spec can check that a press on the
    // menu's backdrop closes only the menu.
    <Dialog open onOpenChange={recordDialogClose}>
      <DialogContent>
        <DialogTitle>Task</DialogTitle>
        <div className="p-4">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

const start = () => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <VisualTestingRoot mode="light">
        <Surface>
          <Row />
        </Surface>
      </VisualTestingRoot>
    </StrictMode>,
  );
  const settle = () => {
    if (!document.querySelector('[data-testid="case-row"]')) {
      requestAnimationFrame(settle);
      return;
    }
    document.documentElement.setAttribute("data-case-ready", "");
  };
  requestAnimationFrame(settle);
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(start);
else start();
