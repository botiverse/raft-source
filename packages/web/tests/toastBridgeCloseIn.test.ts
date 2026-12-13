// closeToastsIn (#proj-workspace:#496): every toast still showing in a document's viewport closes, the object
// window's own there, the app's elsewhere; one already closing is left to finish.
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";

import { closeToastsIn, registerObjectWindowToastManager, setToastManager } from "../src/components/toastBridge";

function fakeManager(toasts: Array<{ id: string; transitionStatus?: string }>) {
  const closed: string[] = [];
  return { closed, manager: { add: () => undefined, close: (id: string) => closed.push(id), toasts } };
}

afterEach(() => setToastManager(null));

test("closes the app's showing toasts, not one already closing", () => {
  const app = fakeManager([{ id: "a" }, { id: "b", transitionStatus: "ending" }, { id: "c" }]);
  setToastManager(app.manager);
  closeToastsIn({} as Document);
  assert.deepEqual(app.closed, ["a", "c"]);
});

test("an object window's document closes that window's toasts only", () => {
  const app = fakeManager([{ id: "a" }]);
  const own = fakeManager([{ id: "w" }]);
  setToastManager(app.manager);
  const doc = {} as Document;
  const off = registerObjectWindowToastManager(doc, own.manager);
  closeToastsIn(doc);
  off();
  assert.deepEqual(own.closed, ["w"]);
  assert.deepEqual(app.closed, []);
});

test("no manager: nothing happens", () => {
  closeToastsIn({} as Document);
});
