import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * A workspace tab's conversation keeps where the reader left it, its very top included, across a channel switch and
 * behind another tab (QA A11 and F2, #proj-workspace:#493), in a real browser: jsdom has no layout, and the bug was
 * in it. The fixture page is packages/web/visual-testing/workspace-panes (state=thread-tab-long: a thread tab with 35
 * replies; state=task-tab-long: task #10's tab, its conversation 35 replies), the real thread and task modules in the
 * real shell.
 *
 * A tab's body leaves the document on a channel switch and is hidden (`display: none`) behind another tab. Its
 * timeline's rows then measure 0: raft-ui's VirtualList took that for their sizes, and on the way back scrolled
 * "the rows above the view" away (a thread at its top came back hundreds of px down, F2), and kept the top row in
 * place from an offset that read 0, undoing the offset the shell puts back (a task's conversation came back at the
 * same spot wherever it was left, A11). Patched until raft-ui ships it: patches/@botiverse__raft-ui@0.114.2.patch.
 *
 * Checked: the row at the view's top and its offset there, before and after; at the very top, scrollTop 0 too.
 *
 * Run: cd packages/web && pnpm exec playwright test -c playwright.visual-testing.config.ts workspaceTabScroll
 */

type Fixture = Record<"switchChannelAway" | "switchChannelBack" | "frontOtherTab" | "frontTabAgain", () => void>;

const SCROLLER = "[data-workspace-tab-body]:not([hidden]) [role=log]";

async function open(page: Page, state: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/visual-testing/workspace-panes/index.html?state=${state}&mode=light`);
  await page.waitForSelector("html[data-case-ready]");
  await expect(page.locator(SCROLLER)).toHaveAttribute("data-loaded-message-count", "35");
}

/** The view: its offset, and the row at its top with where that row's top is in it. */
async function readView(page: Page) {
  return page.locator(SCROLLER).evaluate((el) => {
    const box = el.getBoundingClientRect();
    const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-row-key]")].find((r) => r.getBoundingClientRect().bottom > box.top + 1);
    return {
      scrollTop: Math.round(el.scrollTop),
      row: row?.dataset.timelineRowKey ?? null,
      rowOffset: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
    };
  });
}

/** The reader's wheel over the timeline, until `done` or 40 turns. */
async function wheel(page: Page, deltaY: number, done: (view: Awaited<ReturnType<typeof readView>>) => boolean) {
  const box = (await page.locator(SCROLLER).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let turn = 0; turn < 40 && !done(await readView(page)); turn++) {
    await page.mouse.wheel(0, deltaY);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(400);
}

async function awayAndBack(page: Page, how: "channel" | "tab") {
  const run = (step: keyof Fixture) => page.evaluate((s) => (window as unknown as { workspacePanesFixture: Fixture }).workspacePanesFixture[s](), step);
  await run(how === "channel" ? "switchChannelAway" : "frontOtherTab");
  await page.waitForTimeout(400);
  await run(how === "channel" ? "switchChannelBack" : "frontTabAgain");
  await page.waitForTimeout(800);
}

for (const state of ["thread-tab-long", "task-tab-long"]) {
  for (const how of ["channel", "tab"] as const) {
    test(`${state}: at its very top, it is at its top again after ${how === "channel" ? "a channel switch" : "another tab"}`, async ({ page }) => {
      await open(page, state);
      await wheel(page, -400, (view) => view.scrollTop === 0);
      const before = await readView(page);
      expect(before.scrollTop).toBe(0);
      await awayAndBack(page, how);
      expect(await readView(page)).toEqual(before);
    });

    test(`${state}: scrolled up part way, the same reply is at the same place after ${how === "channel" ? "a channel switch" : "another tab"}`, async ({ page }) => {
      await open(page, state);
      // It opens at its end; three turns up leave it in the middle, off both ends.
      let turns = 0;
      await wheel(page, -300, () => turns++ >= 3);
      const before = await readView(page);
      expect(before.scrollTop).toBeGreaterThan(200);
      expect(before.row).toMatch(/^message:/);
      await awayAndBack(page, how);
      const after = await readView(page);
      expect(after.row).toBe(before.row);
      expect(Math.abs(after.rowOffset! - before.rowOffset!)).toBeLessThanOrEqual(2);
    });
  }
}
