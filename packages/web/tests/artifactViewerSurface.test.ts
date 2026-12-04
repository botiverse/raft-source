import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { artifactViewerSurface } from "../src/apps/artifacts/artifactAnalytics";

// `artifact_opened.surface` (docs/analytics/product-events.md): the desktop mini window is `window`, apart from an
// expanded viewer in the main window, though it is drawn expanded too.
describe("artifactViewerSurface", () => {
  it("records the desktop mini window as window, even drawn expanded", () => {
    assert.equal(artifactViewerSurface({ inWindow: true, phone: false, expanded: true }), "window");
  });
  it("keeps the main window's surfaces", () => {
    assert.equal(artifactViewerSurface({ inWindow: false, phone: false, expanded: true }), "maximized");
    assert.equal(artifactViewerSurface({ inWindow: false, phone: false, expanded: false }), "side");
    assert.equal(artifactViewerSurface({ inWindow: false, phone: true, expanded: true }), "phone");
  });
});
