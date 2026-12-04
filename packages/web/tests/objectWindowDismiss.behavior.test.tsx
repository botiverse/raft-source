// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// An object window (a Chat, Thread or Artifact window, features/objectWindows) is another document the main
// window's code draws into: its presses and keys never reach the main window's document, and its nodes are another
// realm's (`node instanceof Element` is false for them). The dismiss audit found dismissal code that listened on the
// globals or checked `instanceof` (PR 6):
// - a message's quick-reaction bar never closed on a press in its own window;
// - the otter's panel closed under a menu opened over it there (the press and Esc on that menu weren't noted as the
//   menu's, and a focus moving onto it wasn't seen as on a layer);
// - a dialog under a lightbox there closed with it (its foreign-layer check never matched), and a modal opened from
//   state there gave the focus back to nothing.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import type { ReactNode } from "react";

import { OwnerDocumentContext } from "../src/utils/ownerDocument";
import type { OwnerWindow } from "../src/utils/ownerDocument";
import { useReactionBarPressOutside } from "../src/components/message/useReactionBarPressOutside";
import { useLayerAbovePanel } from "../src/assistant/assistantOtterLayers";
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

test("the otter's panel in an object window stays open for a press, a focus move or Esc on a menu opened over it", () => {
  const own = otherWindow();
  let api: ReturnType<typeof useLayerAbovePanel> | null = null;
  function Otter() {
    api = useLayerAbovePanel(true);
    return <div ref={api.panelRef} data-testid="otter-panel" />;
  }
  renderIn(own, <Otter />);
  // A menu over the panel, drawn in the same window (a message's context menu, marked as a dismiss layer).
  const menu = own.doc.createElement("div");
  menu.setAttribute("data-dismiss-layer", "");
  const item = own.doc.createElement("button");
  menu.append(item);
  own.doc.body.append(menu);
  const details = (reason: string, event: Event) => {
    const outcome = { canceled: false, propagates: false };
    const kept = api!.keepsOpen({ reason, event, cancel: () => { outcome.canceled = true; }, allowPropagation: () => { outcome.propagates = true; } });
    return { kept, ...outcome };
  };

  // The focus moving onto the menu's item: on a layer, whatever began the gesture.
  const focusOut = eventOf(own.win, "focusout", { relatedTarget: item });
  assert.deepEqual(details("focus-out", focusOut), { kept: true, canceled: true, propagates: false });

  // Esc while the menu is open: noted as the window's key begins, so the menu's Esc, and it goes on to the menu.
  const escape = eventOf(own.win, "keydown", { key: "Escape" });
  act(() => {
    own.doc.body.dispatchEvent(escape);
  });
  assert.deepEqual(details("escape-key", escape), { kept: true, canceled: true, propagates: true });

  // With the menu gone, a press outside the panel closes it.
  menu.remove();
  const press = eventOf(own.win, "pointerdown");
  act(() => {
    own.doc.body.dispatchEvent(press);
  });
  assert.deepEqual(details("outside-press", press), { kept: false, canceled: false, propagates: false });
});

test("a docked otter's panel is drawn in the main window: a menu over it there is noted there, not in its composer's window", () => {
  const own = otherWindow();
  let api: ReturnType<typeof useLayerAbovePanel> | null = null;
  function Otter() {
    // Docked: portalled into the main window's body (AssistantOtter), so that is the document it names.
    api = useLayerAbovePanel(true, document);
    return <div ref={api.panelRef} />;
  }
  renderIn(own, <Otter />);
  const menu = document.createElement("div");
  menu.setAttribute("data-dismiss-layer", "");
  document.body.append(menu);
  const kept = (event: Event) => api!.keepsOpen({ reason: "escape-key", event, cancel: () => {}, allowPropagation: () => {} });
  try {
    const elsewhere = eventOf(own.win, "keydown", { key: "Escape" });
    act(() => {
      own.doc.body.dispatchEvent(elsewhere);
    });
    assert.equal(kept(elsewhere), false, "a key in its composer's window says nothing of the main window's menu");
    const escape = eventOf(window, "keydown", { key: "Escape" });
    act(() => {
      document.body.dispatchEvent(escape);
    });
    assert.equal(kept(escape), true, "Esc in the main window, with the menu open over the panel there, is the menu's");
  } finally {
    menu.remove();
  }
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
