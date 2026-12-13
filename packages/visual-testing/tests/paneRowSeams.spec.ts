import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * Panes side by side on a desktop: their heads' seams join (#triage:#779). The
 * announcement strip under a conversation's header was 41px beside an
 * Artifact pane's 44px version row ("v1 ⌄"), so its seam sat 3px above the
 * pane's and the two lines didn't meet.
 *
 * Generic over the case's columns (`[data-pane-sample]`, PaneSeamsCases.tsx):
 * in each, the seams of its head rows as laid out (every element across the
 * column with a bottom border, from the top down to its first row that has
 * none), and the nth seam of every column at the same y (within 0.5px). A
 * pane added to the case is checked with no assertion of its own.
 *
 * Activity beside a conversation (#triage:#781): desktop Activity's list in
 * col 2, its filter row (Filter, Mark all read) beside the conversation's
 * announcement strip. Its row was raft-ui's list-toolbar height, the header
 * height only in a window at least 600px tall with a mouse: in a shorter
 * window it stayed 44px beside the 40px short head (`.activity.short`).
 *
 * The structure check (packages/web/tests/paneRow.guard.test.ts) is the PR
 * gate; this measures the real layout. Visual browser CI runs it on selected
 * staging pushes and daily runs, not on ordinary PR checks.
 */

/** Each case, the window it is measured in, and the row whose arrival means its columns are laid out. */
const CASES: { id: string; viewport: { width: number; height: number }; ready: string }[] = [
  // The Artifact tab's row comes once the fake source has answered and the tab's chunk has loaded.
  { id: "components.workspace.pane-seams.split", viewport: { width: 1440, height: 860 }, ready: "[data-testid=artifact-tab-tool-row]" },
  { id: "components.workspace.pane-seams.split.dark", viewport: { width: 1440, height: 860 }, ready: "[data-testid=artifact-tab-tool-row]" },
  { id: "components.workspace.pane-seams.activity", viewport: { width: 1440, height: 860 }, ready: "[data-testid=inbox-toolbar]" },
  // Under 600px tall: every head is the short head.
  { id: "components.workspace.pane-seams.activity.short", viewport: { width: 1440, height: 560 }, ready: "[data-testid=inbox-toolbar]" },
];
/** How many head rows a column has at least: its top bar and the row under it. */
const HEAD_ROWS = 2;

test.use({ hasTouch: false, viewport: { width: 1440, height: 860 } });

interface Column {
  name: string;
  /** Its head rows' seams: each the bottom edge of the row's bottom border, from the top. */
  seams: number[];
}

async function measure(page: Page, { id: caseId, viewport, ready }: (typeof CASES)[number]): Promise<Column[]> {
  await page.setViewportSize(viewport);
  await page.goto(`/visual-testing.html?case=${caseId}`);
  await page.waitForSelector(`[data-visual-case='${caseId}'] [data-pane-sample]`);
  await page.waitForSelector(`[data-visual-case='${caseId}'] ${ready}`);
  // Rows are token heights, but measure once the web fonts have loaded and laid out.
  await page.evaluate(() => document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null)))));
  expect(await page.evaluate(() => matchMedia("(pointer: fine)").matches), "the page sees a fine pointer").toBe(true);
  return page.evaluate((caseId) => {
    const columns = [...document.querySelectorAll<HTMLElement>(`[data-visual-case='${caseId}'] [data-pane-sample]`)];
    return columns.map((column) => {
      const box = column.getBoundingClientRect();
      // A head row spans the column (less its own end border); a control's or a tab's border doesn't.
      const rows = [...column.querySelectorAll<HTMLElement>("*")]
        .map((el) => ({ el, r: el.getBoundingClientRect(), border: parseFloat(getComputedStyle(el).borderBottomWidth) }))
        .filter(({ r }) => r.width >= box.width - 2 && r.height > 0 && r.height < 120);
      const seams: number[] = [];
      let y = box.top;
      // Down from the top: the next row that starts where the last one ended; it is a head row while it has a seam.
      for (;;) {
        const next = rows.filter(({ r }) => Math.abs(r.top - y) < 0.5 && r.bottom > y + 0.5).sort((a, b) => b.border - a.border || a.r.height - b.r.height)[0];
        if (!next || next.border === 0) break;
        seams.push(next.r.bottom - box.top);
        y = next.r.bottom;
      }
      return { name: column.dataset.paneSample ?? "", seams };
    });
  }, caseId);
}

for (const testCase of CASES) {
  test(`${testCase.id}: every pane's head seams line up with the panes beside it`, async ({ page }) => {
    const columns = await measure(page, testCase);
    expect(columns.length, "the case's columns").toBeGreaterThanOrEqual(2);
    for (const column of columns) {
      expect(column.seams.length, `${column.name}: its head rows (seams ${JSON.stringify(column.seams)})`).toBeGreaterThanOrEqual(HEAD_ROWS);
    }
    const [first, ...rest] = columns;
    for (let index = 0; index < HEAD_ROWS; index += 1) {
      for (const column of rest) {
        const delta = Math.abs(column.seams[index] - first.seams[index]);
        expect(delta, `seam ${index + 1}: ${column.name} at ${column.seams[index]}px, ${first.name} at ${first.seams[index]}px`).toBeLessThanOrEqual(0.5);
      }
    }
  });
}
