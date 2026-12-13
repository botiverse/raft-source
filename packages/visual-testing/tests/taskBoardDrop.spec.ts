import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

/**
 * A card dragged to another column of the Tasks page's board (TasksBoardView, raft-ui TaskDnd), in a real browser:
 * jsdom has no layout, so no collision, no scroll and no glide. The fixture page is
 * packages/web/visual-testing/task-board-drop (Todo and In progress, 40 cards each, each column scrolling on its own;
 * a status write answers after 600ms, or is refused with ?fail=1). The hook and column logic is also unit-tested in
 * packages/web/tests/tasksPagePerf.behavior.test.tsx.
 *
 * - While dragging, the column under the card takes it (`data-drag-into`), the copy shows that column's status,
 *   and the card stays in its own column, dimmed.
 * - On release the card is at the top of its new column at once, before the server answers, and in view: neither
 *   column jumps when it is in view already, and a column scrolled down (its rows held in place as cards come and
 *   go) scrolls up to it, also when it lands far above the column's view.
 * - It stays there through the server's answer, with the columns' server counts current (the re-read a column
 *   starts when its cards disagree with the count waits for the answer, so it can't hide the card).
 * - Once the server accepts it, the columns' counts are read again, with no realtime echo.
 * - An unassigned To-do moved to In progress is claimed (PATCH /tasks/:id/claim), not set by status.
 * - A refused write puts it back.
 *
 * Run: cd packages/web && pnpm exec playwright test -c playwright.visual-testing.config.ts taskBoardDrop
 */

const column = (page: Page, status: string) => page.getByTestId(`task-board-column-${status}`);
const card = (scope: Page | Locator, id: string) => scope.locator(`[data-testid="task-board-draggable-card"][data-task-id="${id}"]`);

async function open(page: Page, query = "") {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/visual-testing/task-board-drop/index.html${query}`);
  await page.waitForSelector("html[data-case-ready]");
}

/** A column's own scroller (BoardColumnCards): its cards scroll in it, its heading stays. */
const columnScroller = (page: Page, status: string) => column(page, status).locator("[data-task-column-scroller]");

/** Picks `source` up with the mouse and holds it over the In progress column, 200px into its cards. */
async function dragOverInProgress(page: Page, source: Locator) {
  const from = (await source.boundingBox())!;
  const target = (await columnScroller(page, "in_progress").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2, { steps: 3 });
  await page.mouse.move(target.x + target.width / 2, target.y + 200, { steps: 12 });
}

/** Whether `locator` lies wholly inside the scroller of the column `status`. */
async function inView(page: Page, locator: Locator, status: string): Promise<boolean> {
  const box = (await locator.boundingBox())!;
  const view = (await columnScroller(page, status).boundingBox())!;
  return box.y >= view.y - 0.5 && box.y + box.height <= view.y + view.height + 0.5;
}

/** Checks every 50ms until the server has answered `writes` writes, and 200ms more, that `locator` is there. */
async function staysThrough(page: Page, locator: Locator, writes: number) {
  for (let after = 0; after < 4;) {
    expect(await locator.count(), "the moved card stays in its new column").toBe(1);
    if ((await page.locator("html").getAttribute("data-writes")) === String(writes)) after += 1;
    await page.waitForTimeout(50);
  }
}

const scrollTop = (page: Page, status: string) => columnScroller(page, status).evaluate((el) => el.scrollTop);
/** Scrolls the column `status` as the person does (its list renders the rows there). */
async function scrollColumn(page: Page, status: string, top: number) {
  await columnScroller(page, status).evaluate((el, value) => { el.scrollTop = value; }, top);
  await page.waitForTimeout(200);
}
const firstCardOf = (page: Page, status: string) =>
  column(page, status).locator('[data-testid="task-board-draggable-card"]').first().getAttribute("data-task-id");

test("dragging over another column: the column takes the card, the copy shows its status, the card stays home", async ({ page }) => {
  await open(page);
  const source = card(page, "todo-1");
  await dragOverInProgress(page, source);
  await expect(column(page, "in_progress")).toHaveAttribute("data-drag-into", "");
  await expect(column(page, "todo")).not.toHaveAttribute("data-drag-into", "");
  const copy = page.locator('[data-slot="task-drag-overlay"]');
  const inProgressIcon = await card(page, "in_progress-0").locator('[data-slot="task-status-icon"]').first().getAttribute("data-status");
  const todoIcon = await card(page, "todo-0").locator('[data-slot="task-status-icon"]').first().getAttribute("data-status");
  expect(inProgressIcon).not.toBe(todoIcon);
  await expect(copy.locator('[data-slot="task-status-icon"]').first()).toHaveAttribute("data-status", inProgressIcon!);
  await expect(card(column(page, "todo"), "todo-1")).toHaveAttribute("data-drag-origin", "");
  await page.keyboard.press("Escape");
  await page.mouse.up();
});

test("a drop lands at the top of the new column at once and stays in view", async ({ page }) => {
  await open(page);
  const before = [await scrollTop(page, "todo"), await scrollTop(page, "in_progress")];
  await dragOverInProgress(page, card(page, "todo-1"));
  // How long the copy outlives the release: it glides (160ms) only when the card is already in a place to glide to.
  await page.evaluate(() => {
    const w = window as unknown as { glide?: number };
    window.addEventListener("pointerup", () => {
      const released = performance.now();
      const check = () => {
        if (document.querySelector('[data-slot="task-drag-overlay"]')) requestAnimationFrame(check);
        else w.glide = performance.now() - released;
      };
      check();
    }, { once: true, capture: true });
  });
  await page.mouse.up();
  // Before the server answers (600ms): already in its new place.
  await expect(card(column(page, "in_progress"), "todo-1")).toBeVisible({ timeout: 300 });
  expect(await page.locator("html").getAttribute("data-writes")).toBeNull();
  expect(await firstCardOf(page, "in_progress")).toBe("todo-1");
  await expect(card(column(page, "todo"), "todo-1")).toHaveCount(0);
  await staysThrough(page, card(column(page, "in_progress"), "todo-1"), 1);
  await expect.poll(() => page.evaluate(() => (window as unknown as { glide?: number }).glide ?? null)).not.toBeNull();
  expect(await page.evaluate(() => (window as unknown as { glide: number }).glide), "the copy glides into the card's new place").toBeGreaterThan(100);
  await expect(page.locator("html")).toHaveAttribute("data-writes", "1");
  await page.waitForTimeout(300);
  expect([await scrollTop(page, "todo"), await scrollTop(page, "in_progress")], "neither column jumps").toEqual(before);
  expect(await inView(page, card(column(page, "in_progress"), "todo-1"), "in_progress")).toBe(true);
});

test("a drop from deep in a long column on a column scrolled down scrolls the moved card into view at its top", async ({ page }) => {
  await open(page);
  // Both columns scrolled far down: the card lands at the top of In progress, far above its view (and out of the
  // rows its list has rendered), and the column holds the rows in view as cards come and go.
  await scrollColumn(page, "todo", 2000);
  await scrollColumn(page, "in_progress", 2000);
  const sourceId = await columnScroller(page, "todo").evaluate((scroller) => {
    const view = scroller.getBoundingClientRect();
    const cards = Array.from(scroller.querySelectorAll<HTMLElement>('[data-testid="task-board-draggable-card"]'));
    return cards.find((el) => {
      const box = el.getBoundingClientRect();
      return box.top >= view.top && box.bottom <= view.bottom;
    })?.dataset.taskId ?? null;
  });
  expect(sourceId, "a card in view deep in Todo").not.toBeNull();
  const source = card(page, sourceId!);
  await dragOverInProgress(page, source);
  await page.mouse.up();
  const moved = card(column(page, "in_progress"), sourceId!);
  // Scrolled to, before the answer.
  await expect.poll(async () => (await moved.count()) > 0 && inView(page, moved, "in_progress"), { timeout: 500 }).toBe(true);
  expect(await page.locator("html").getAttribute("data-writes")).toBeNull();
  expect(await scrollTop(page, "in_progress"), "only as far as the card: the top of the column").toBeLessThan(200);
  await expect(page.locator("html")).toHaveAttribute("data-writes", "1");
  await page.waitForTimeout(300);
  expect(await inView(page, moved, "in_progress"), "still in view once the server has answered").toBe(true);
  expect(await firstCardOf(page, "in_progress")).toBe(sourceId);
});

test("a refused move puts the card back in its own column", async ({ page }) => {
  await open(page, "?fail=1");
  await dragOverInProgress(page, card(page, "todo-1"));
  await page.mouse.up();
  await expect(card(column(page, "in_progress"), "todo-1")).toBeVisible({ timeout: 300 });
  await expect(page.locator("html")).toHaveAttribute("data-writes", "1");
  await expect(card(column(page, "todo"), "todo-1")).toBeVisible();
  await expect(card(column(page, "in_progress"), "todo-1")).toHaveCount(0);
});

test("an unassigned To-do dropped on In progress is claimed, and lands at once", async ({ page }) => {
  await open(page);
  await dragOverInProgress(page, card(page, "todo-unassigned"));
  await page.mouse.up();
  const moved = card(column(page, "in_progress"), "todo-unassigned");
  await expect(moved).toBeVisible({ timeout: 300 });
  expect(await page.locator("html").getAttribute("data-writes")).toBeNull();
  await staysThrough(page, moved, 1);
  await expect(page.locator("html")).toHaveAttribute("data-last-write", "claim");
  expect(await firstCardOf(page, "in_progress")).toBe("todo-unassigned");
});

test("an accepted move's columns show the new counts, with no realtime echo", async ({ page }) => {
  // Counts are read again at most every 10s after a change (useTasksPageData COUNTS_REFRESH_MIN_INTERVAL_MS).
  test.setTimeout(45_000);
  await open(page);
  const count = (status: string) => column(page, status).locator('[data-slot="task-board-column-count"]');
  await expect(count("todo")).toHaveText("41");
  await expect(count("in_progress")).toHaveText("40");
  await dragOverInProgress(page, card(page, "todo-1"));
  await page.mouse.up();
  await expect(page.locator("html")).toHaveAttribute("data-writes", "1");
  await expect(count("todo")).toHaveText("40", { timeout: 15_000 });
  await expect(count("in_progress")).toHaveText("41");
  await expect(card(column(page, "in_progress"), "todo-1")).toBeVisible();
});
