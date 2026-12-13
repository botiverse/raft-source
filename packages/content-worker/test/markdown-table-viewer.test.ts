import assert from "node:assert/strict";
import test from "node:test";
import { Script } from "node:vm";

import { renderMarkdownToHtml } from "../src/markdown";

function scriptsOf(page: string): string[] {
  return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!);
}

const viewerScript = (page: string) => scriptsOf(page).find((script) => script.includes("table-viewer"));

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

test("table viewer script handles mobile-only history pushState/popstate and re-reports landscape on host re-attach", () => {
  const script = viewerScript(renderMarkdownToHtml("| A | B |\n|---|---|\n| 1 | 2 |\n", "Doc"));
  assert.ok(script);
  assert.match(script, /if \(!inFrame \|\| !hostOrientationSupported \|\| activeHistoryToken !== 0\) return;/);
  assert.match(script, /window\.history\.pushState/);
  assert.match(script, /addEventListener\("popstate"/);
  assert.match(script, /hostOrientationSupported && hostOrigin && landscapeLocked/);
});
