// An object's own window (an Artifact's, #337 PR3) is drawn by the main window's code into another document: the
// comment column's resize handle there must follow the pointer in that window. It listened on the main window, so a
// drag in the object window never moved the seam (xxchan: the comments column couldn't be dragged wider there).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render } from "@testing-library/react";

import { TestIntlProvider } from "./helpers/intl";
import ColumnResizeHandle from "../src/components/ui/ColumnResizeHandle";
import type { ColumnWidthSource } from "../src/components/ui/ColumnResizeHandle";

/** A pointer event of `view`'s own realm (jsdom has no PointerEvent), with the fields the handle reads. */
function pointer(view: Window, type: string, fields: { pointerId: number; clientX: number; button?: number }) {
  const event = new (view as Window & typeof globalThis).Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries({ button: 0, ...fields })) Object.defineProperty(event, key, { value });
  return event;
}

describe("a column's resize handle in another window", () => {
  let frame: HTMLIFrameElement | null = null;
  afterEach(() => {
    cleanup();
    frame?.remove();
    frame = null;
  });

  it("follows a drag on its own window, not the main one", () => {
    frame = document.createElement("iframe");
    document.body.append(frame);
    const ownWindow = frame.contentWindow!;
    const ownDoc = frame.contentDocument!;
    assert.ok(ownWindow !== window, "a second window");
    const column = ownDoc.createElement("aside");
    ownDoc.body.append(column);

    const previews: number[] = [];
    const commits: Array<number | undefined> = [];
    let width = 400;
    const source: ColumnWidthSource = {
      width,
      min: 320,
      get: () => width,
      preview: (next) => {
        previews.push(next);
        width = next;
      },
      commit: (next) => commits.push(next),
      reset: () => {},
    };
    render(
      <TestIntlProvider>
        <ColumnResizeHandle column="artifactComments" edge="left" source={source} outsideRow data-testid="handle" />
      </TestIntlProvider>,
      { container: column },
    );
    const handle = column.querySelector<HTMLElement>("[data-testid='handle']");
    assert.ok(handle !== null, "the handle is drawn in the other document");

    handle.dispatchEvent(pointer(ownWindow, "pointerdown", { pointerId: 7, clientX: 500 }));
    // The column's left edge: moving the pointer 40px left makes it 40px wider.
    ownWindow.dispatchEvent(pointer(ownWindow, "pointermove", { pointerId: 7, clientX: 460 }));
    assert.deepEqual(previews, [440], "the drag in its own window moves the seam");
    ownWindow.dispatchEvent(pointer(ownWindow, "pointerup", { pointerId: 7, clientX: 460 }));
    assert.deepEqual(commits, [440], "released there, the width is saved");

    // Over, the drag listens nowhere: a later move in either window changes nothing.
    ownWindow.dispatchEvent(pointer(ownWindow, "pointermove", { pointerId: 7, clientX: 300 }));
    window.dispatchEvent(pointer(window, "pointermove", { pointerId: 7, clientX: 300 }));
    assert.deepEqual(previews, [440]);
  });
});
