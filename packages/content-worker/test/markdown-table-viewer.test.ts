import assert from "node:assert/strict";
import test from "node:test";
import { Script } from "node:vm";

import { renderMarkdownToHtml } from "../src/markdown";

function scriptsOf(page: string): string[] {
  return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!);
}

const viewerScript = (page: string) => scriptsOf(page).find((script) => script.includes("table-viewer-bar"));

test("a page with a table carries the fullscreen table viewer; one without does not", () => {
  assert.ok(viewerScript(renderMarkdownToHtml("# Data\n\n| A | B |\n|---|---|\n| 1 | 2 |\n", "Doc")));
  assert.ok(viewerScript(renderMarkdownToHtml("<table><tr><th>A</th></tr><tr><td>1</td></tr></table>\n", "Doc")));
  assert.equal(viewerScript(renderMarkdownToHtml("# Words\n\nNo tables here.\n", "Doc")), undefined);
});

test("the table viewer script compiles cleanly", () => {
  const script = viewerScript(renderMarkdownToHtml("| A | B |\n|---|---|\n| 1 | 2 |\n", "Doc"));
  assert.ok(script);
  assert.doesNotThrow(() => new Script(script));
});

test("the table viewer styles use only the page's --raft-* theme variables", () => {
  const page = renderMarkdownToHtml("| A | B |\n|---|---|\n| 1 | 2 |\n", "Doc");
  const rules = page.split("\n").filter(
    (line) => (line.includes(".table-viewer") || line.includes(".table-expand")) && /(background|color|box-shadow):/.test(line),
  );
  assert.ok(rules.length > 0);
  for (const rule of rules) {
    for (const value of rule.matchAll(/(?:background|color|box-shadow):([^;]+);/g)) {
      const val = value[1]!.trim();
      if (val === "transparent") continue;
      assert.match(val, /var\(--raft-/, rule);
    }
  }
});

test("inline and fullscreen tables do not lock column 0 or emit CSV export controls", () => {
  const page = renderMarkdownToHtml("| Name | Col2 |\n|---|---|\n| Puma | 1.1 |\n", "Doc");
  assert.equal(page.includes("CSV"), false);
  assert.equal(page.includes("position: sticky; left:"), false);
});

const overlayBackScript = (page: string) => scriptsOf(page).find((script) => script.includes("__raftOverlayBack") && script.includes("raft:overlay-state"));

test("shared overlay back-intercept script is emitted for images or tables, compiles, and coordinates LIFO back handling", () => {
  const tablePage = renderMarkdownToHtml("| A | B |\n|---|---|\n| 1 | 2 |\n", "Doc");
  const imagePage = renderMarkdownToHtml("![chart](chart.png)\n", "Doc");
  const plainPage = renderMarkdownToHtml("# Words\n\nNothing to expand.\n", "Doc");

  const tableScript = viewerScript(tablePage);
  assert.ok(tableScript);
  assert.match(tableScript, /if \(!inFrame \|\| !hostOrientationSupported \|\| hostBackInterceptSupported \|\| activeHistoryToken !== 0\) return;/);
  assert.match(tableScript, /window\.history\.pushState/);
  assert.match(tableScript, /addEventListener\("popstate"/);
  assert.match(tableScript, /hostOrientationSupported && hostOrigin && landscapeLocked/);
  assert.match(tableScript, /__raftOverlayBack\.open\("table"/);

  const imageScript = scriptsOf(imagePage).find((script) => script.includes("image-viewer"));
  assert.ok(imageScript);
  assert.match(imageScript, /__raftOverlayBack\.open\("image", shut\)/);
  assert.match(imageScript, /__raftOverlayBack\.close\("image"\)/);

  const overlayScript = overlayBackScript(tablePage);
  assert.ok(overlayScript);
  assert.ok(overlayBackScript(imagePage));
  assert.equal(overlayBackScript(plainPage), undefined);

  // Execute the shared overlay script in a sandboxed VM to verify exact wire behavior.
  const posted: Array<{ data: unknown; origin: string }> = [];
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const fakeParent = {
    postMessage(data: unknown, origin: string) {
      posted.push({ data: JSON.parse(JSON.stringify(data)), origin });
    },
  };
  const fakeWindow: Record<string, unknown> = {
    parent: fakeParent,
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  const vmScript = new Script(overlayScript);
  vmScript.runInNewContext({ window: fakeWindow });

  assert.deepEqual(posted, [{ data: { type: "raft:orientation-query" }, origin: "*" }]);

  const dispatch = (type: string, event: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };

  // Capability handshake from host origin.
  const hostOrigin = "https://app.raft.build";
  dispatch("message", {
    source: fakeParent,
    origin: hostOrigin,
    data: { type: "raft:orientation-capability", supported: true, backIntercept: true },
  });

  const bridge = fakeWindow.__raftOverlayBack as { open: (id: string, close: () => void) => void; close: (id: string) => void };
  const closed: string[] = [];

  // Open table, then image on top: only first open emits open=true.
  bridge.open("table", () => {
    closed.push("table");
    bridge.close("table");
  });
  bridge.open("image", () => {
    closed.push("image");
    bridge.close("image");
  });
  assert.deepEqual(posted.slice(1), [{ data: { type: "raft:overlay-state", open: true }, origin: hostOrigin }]);

  // Wrong origin Back is ignored.
  dispatch("message", {
    source: fakeParent,
    origin: "https://evil.example",
    data: { type: "raft:host-back", id: "evil-1" },
  });
  assert.deepEqual(closed, []);

  // First Back closes topmost overlay ("image") and keeps overlay state active while "table" remains open.
  dispatch("message", {
    source: fakeParent,
    origin: hostOrigin,
    data: { type: "raft:host-back", id: "back-1" },
  });
  assert.deepEqual(closed, ["image"]);
  assert.deepEqual(posted.at(-1), {
    data: { type: "raft:host-back-result", id: "back-1", handled: true },
    origin: hostOrigin,
  });

  // Second Back closes "table", clears overlay state (open=false), and replies handled=true.
  dispatch("message", {
    source: fakeParent,
    origin: hostOrigin,
    data: { type: "raft:host-back", id: "back-2" },
  });
  assert.deepEqual(closed, ["image", "table"]);
  assert.deepEqual(posted.slice(-2), [
    { data: { type: "raft:overlay-state", open: false }, origin: hostOrigin },
    { data: { type: "raft:host-back-result", id: "back-2", handled: true }, origin: hostOrigin },
  ]);

  // Third Back with no open overlays replies handled=false.
  dispatch("message", {
    source: fakeParent,
    origin: hostOrigin,
    data: { type: "raft:host-back", id: "back-3" },
  });
  assert.deepEqual(posted.at(-1), {
    data: { type: "raft:host-back-result", id: "back-3", handled: false },
    origin: hostOrigin,
  });
});
