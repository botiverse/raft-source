// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// An object window (a Chat, Thread or Artifact window, features/objectWindows) is another document the main
// window's code draws into: its presses and keys never reach the main window's document, and its nodes are another
// realm's (`node instanceof Element` is false for them). The dismiss audit found dismissal code that listened on the
// globals or checked `instanceof` (PR 6):
// - a message's quick-reaction bar never closed on a press in its own window;
// - a dialog under a lightbox there closed with it (its foreign-layer check never matched), and a modal opened from
//   state there gave the focus back to nothing.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import type { ReactNode } from "react";

import { OwnerDocumentContext } from "../src/utils/ownerDocument";
import type { OwnerWindow } from "../src/utils/ownerDocument";
import { useReactionBarPressOutside } from "../src/components/message/useReactionBarPressOutside";
import { isFromForeignLayer, useOpenerFocus } from "../src/components/ui/useOverlayLayer";

let iframe: HTMLIFrameElement | null = null;

afterEach(() => {
  cleanup();
  iframe?.remove();
  iframe = null;
});

/** A second window, as an object window is: its own document and realm. */
function otherWindow(): { doc: Document; win: OwnerWindow } {
  iframe = document.createElement("iframe");
  document.body.append(iframe);
  const win = iframe.contentWindow as OwnerWindow;
  assert.ok(win !== (window as unknown), "a second window");
  return { doc: iframe.contentDocument!, win };
}

/** Draw `children` into `doc` (an object window's), as ObjectWindowsHost does. */
function renderIn(own: { doc: Document; win: OwnerWindow }, children: ReactNode) {
  const container = own.doc.createElement("div");
  own.doc.body.append(container);
  return render(<OwnerDocumentContext.Provider value={own}>{children}</OwnerDocumentContext.Provider>, { container });
}

/** An event of `view`'s own realm (jsdom has no PointerEvent), with the fields read. */
function eventOf(view: Window, type: string, fields: Record<string, unknown> = {}): Event {
  const event = new (view as OwnerWindow).Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(event, key, { value });
  return event;
}

test("a message's reaction bar in an object window closes on a press in that window, not the main one's", () => {
  const own = otherWindow();
  let closed = 0;
  function Bar() {
    const tapOpenedAt = useRef(Number.NEGATIVE_INFINITY);
    useReactionBarPressOutside(true, () => { closed += 1; }, tapOpenedAt, 400);
    return <div data-message-affordance="reaction-picker"><button type="button" data-testid="bar-reaction">👍</button></div>;
  }
  renderIn(own, <Bar />);
  const reaction = own.doc.querySelector("[data-testid='bar-reaction']")!;

  reaction.dispatchEvent(eventOf(own.win, "pointerdown", { pointerType: "mouse" }));
  assert.equal(closed, 0, "a press on the bar itself keeps it open");
  document.body.dispatchEvent(eventOf(window, "pointerdown", { pointerType: "mouse" }));
  assert.equal(closed, 0, "a press in the main window is not outside a bar drawn in another");
  own.doc.body.dispatchEvent(eventOf(own.win, "pointerdown", { pointerType: "mouse" }));
  assert.equal(closed, 1, "a press elsewhere in its own window closes it");
});

test("a dialog in an object window: a press on a layer over it is the layer's, and the focus goes back to its opener", () => {
  const own = otherWindow();
  const popup = own.doc.createElement("div");
  const lightbox = own.doc.createElement("div");
  lightbox.setAttribute("data-slot", "lightbox-portal");
  const image = own.doc.createElement("img");
  lightbox.append(image);
  own.doc.body.append(popup, lightbox);
  assert.equal(isFromForeignLayer(eventOf(own.win, "pointerdown", { target: image }), popup), true, "the lightbox over it took the press");
  assert.equal(isFromForeignLayer(eventOf(own.win, "pointerdown", { target: own.doc.body }), popup), false, "a press on that window's page is the dialog's");

  const opener = own.doc.createElement("button");
  own.doc.body.append(opener);
  opener.focus();
  let finalFocus: (() => HTMLElement | boolean) | null = null;
  function Modal() {
    finalFocus = useOpenerFocus();
    return null;
  }
  renderIn(own, <Modal />);
  assert.equal(finalFocus!() === opener, true, "the opener focused in its own window");
});
