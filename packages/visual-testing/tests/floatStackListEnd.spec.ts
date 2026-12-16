import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * Hints above the composer float, one at a time on the composer's edge (raft-design
 * working-agents.md, "Hints above the composer"; artin, #proj-mobile:7ebe2479), in a real browser:
 * jsdom has no layout. The fixture is the real MessageTimeline (40 rows) with the status row
 * (agent_status_chips_v0, two agents working) and the real composer; Send brings the out-of-channel
 * mention card (packages/web/visual-testing/FloatStackListEndCases.tsx).
 *
 * - The status row reserves room (scheme A): while it shows, the list's end grows by its height, so
 *   the last message's reaction is whole above it and takes the pointer.
 * - The card sits directly on the composer and covers the row: while it shows the row is not drawn
 *   nor in the accessibility tree, and comes back once the card goes.
 * - The card is a pure float: the list makes no room for it. A row it covers keeps its room, so the
 *   card coming or going moves nothing.
 * - A reader at the end stays at the end as hints come and go; one scrolled up keeps the row at the
 *   view's top at the same offset.
 * - Back to bottom stands above the card (pending-mention-float.with-status, which shows it).
 *
 * Run: cd packages/web && pnpm exec playwright test -c playwright.visual-testing.config.ts floatStackListEnd
 */

const CASE = "/visual-testing.html?case=components.message-list.float-stack-end.phone";
const SCROLLER = "[data-visual-case] [role=log]";

declare global {
  interface Window { __floatStack?: { setWorking: (on: boolean) => void } }
}

async function open(page: Page, url = CASE) {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(url);
  await page.waitForSelector("[data-visual-case] form");
  await page.waitForTimeout(500);
}

async function setWorking(page: Page, on: boolean) {
  await page.evaluate((value) => window.__floatStack!.setWorking(value), on);
  await page.waitForTimeout(300);
}

async function showCard(page: Page) {
  await page.locator("button[aria-label='Send']").first().click();
  await expect(page.getByTestId("pending-mention-action-strip")).toBeVisible();
  await page.waitForTimeout(300);
}

async function dismissCard(page: Page) {
  await page.getByRole("button", { name: "Ignore" }).click();
  await expect(page.getByTestId("pending-mention-action-strip")).toHaveCount(0);
  await page.waitForTimeout(300);
}

/** The view: how far from its end, the row at its top and that row's offset, what shows on the composer's edge and the room the list's end takes for it. */
async function readView(page: Page) {
  return page.evaluate((selector) => {
    const el = document.querySelector<HTMLElement>(selector)!;
    const box = el.getBoundingClientRect();
    const row = [...el.querySelectorAll<HTMLElement>("[data-float-stack-row]")].find((r) => r.getBoundingClientRect().bottom > box.top + 1);
    const reaction = document.querySelector<HTMLElement>("[data-testid=float-stack-last-reaction]");
    const line = document.querySelector<HTMLElement>("[data-agent-typing=shown] [data-testid=agent-typing-line]");
    const lineShown = line !== null && line.checkVisibility({ visibilityProperty: true });
    const card = document.querySelector<HTMLElement>("[data-testid=pending-mention-action-strip]");
    const composer = document.querySelector<HTMLElement>("[data-visual-case] form")!;
    const listEnd = document.querySelector<HTMLElement>("[data-testid=agent-typing-list-end]");
    const reactionBox = reaction?.getBoundingClientRect() ?? null;
    const lineTop = lineShown ? line.getBoundingClientRect().top : box.bottom;
    return {
      fromEnd: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
      row: row?.dataset.floatStackRow ?? null,
      rowOffset: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
      lineShown,
      lineHeight: lineShown ? Math.round(line.getBoundingClientRect().height) : 0,
      card: card !== null,
      /** The card's bottom against the composer's top (its box, with its 8px edge). */
      cardGap: card ? Math.abs(card.getBoundingClientRect().bottom - composer.getBoundingClientRect().top) : null,
      listEndRoom: listEnd ? Math.round(listEnd.getBoundingClientRect().height) : 0,
      reactionClearOfLine: reactionBox ? reactionBox.bottom <= lineTop : null,
      reactionHit: reactionBox ? document.elementFromPoint(reactionBox.left + 6, reactionBox.bottom - 3) === reaction : null,
    };
  }, SCROLLER);
}

test("the status row alone reserves room: the last message stands whole above it", async ({ page }) => {
  await open(page);
  const view = await readView(page);
  expect(view).toMatchObject({ lineShown: true, card: false, fromEnd: 0, reactionClearOfLine: true, reactionHit: true });
  expect(view.listEndRoom, "the row's height and 6px").toBe(view.lineHeight + 6);
});

test("with the row and the card, the card sits on the composer and covers the row; the list makes no room for the card", async ({ page }) => {
  await open(page);
  const scrollTop = () => page.evaluate((s) => Math.round(document.querySelector<HTMLElement>(s)!.scrollTop), SCROLLER);
  const before = await scrollTop();
  const rowRoom = (await readView(page)).listEndRoom;
  await showCard(page);
  let view = await readView(page);
  expect(view, "only the card shows, at the end").toMatchObject({ card: true, lineShown: false, fromEnd: 0 });
  expect(view.cardGap!, "the card's bottom touches the composer's top").toBeLessThanOrEqual(1);
  expect(view.listEndRoom, "the covered row keeps its room; the card adds none").toBe(rowRoom);
  expect(await scrollTop(), "the card coming doesn't move the list").toBe(before);
  // Covered: not drawn, nor heard.
  await expect(page.getByTestId("agent-typing-line")).toBeHidden();
  await expect(page.getByTestId("agent-status-chips")).toBeHidden();
  expect(await page.locator("[data-agent-typing=shown]").evaluate((el) => getComputedStyle(el).visibility)).toBe("hidden");

  // The card alone: the same place, no room.
  await setWorking(page, false);
  view = await readView(page);
  expect(view).toMatchObject({ card: true, lineShown: false, listEndRoom: 0, fromEnd: 0 });
  expect(view.cardGap!).toBeLessThanOrEqual(1);

  // The row comes back while the card shows: still covered, its room back.
  await setWorking(page, true);
  view = await readView(page);
  expect(view).toMatchObject({ card: true, lineShown: false, fromEnd: 0 });
  expect(view.listEndRoom).toBe(rowRoom);

  // The card goes: the row shows again in its place, and the list doesn't move.
  const covered = await scrollTop();
  await dismissCard(page);
  expect(await scrollTop(), "the card going doesn't move the list").toBe(covered);
  view = await readView(page);
  expect(view).toMatchObject({ card: false, lineShown: true, fromEnd: 0, reactionClearOfLine: true, reactionHit: true });
  expect(view.listEndRoom).toBe(view.lineHeight + 6);
});

test("the end fade drops the row's band while the card covers the row", async ({ page }) => {
  await open(page);
  const fadeHeight = () => page.evaluate(() => Math.round(
    document.querySelector("[data-visual-case] [data-slot=message-list-end-fade]")!.getBoundingClientRect().height,
  ));
  const withRow = await fadeHeight();
  await setWorking(page, false);
  const alone = await fadeHeight();
  expect(withRow).toBeGreaterThan(alone);
  await setWorking(page, true);
  await showCard(page);
  expect(await fadeHeight(), "as with nothing on the edge").toBe(alone);
});

test("no hint shows: the list's end is its normal one, no room added", async ({ page }) => {
  await open(page);
  await setWorking(page, false);
  expect(await readView(page)).toMatchObject({ lineShown: false, card: false, listEndRoom: 0, fromEnd: 0, reactionHit: true });
  expect(await page.getByTestId("composer-float-list-end").count(), "no card spacer").toBe(0);
});

test("scrolled up, the row at the view's top stays at the same offset while hints come and go", async ({ page }) => {
  await open(page);
  const box = (await page.locator(SCROLLER).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  for (let turn = 0; turn < 3; turn++) {
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(60);
  }
  await page.waitForTimeout(400);
  const before = await readView(page);
  expect(before.fromEnd, "off the end").toBeGreaterThan(300);
  const at = ({ row, rowOffset }: Awaited<ReturnType<typeof readView>>) => ({ row, rowOffset });

  await setWorking(page, false);
  expect(at(await readView(page)), "the row goes").toEqual(at(before));
  await setWorking(page, true);
  expect(at(await readView(page)), "the row comes back").toEqual(at(before));
  await showCard(page);
  expect(at(await readView(page)), "the card covers the row").toEqual(at(before));
  await dismissCard(page);
  expect(at(await readView(page)), "the card goes").toEqual(at(before));
});

test("Back to bottom stands above the card, which covers the status line", async ({ page }) => {
  await open(page, "/visual-testing.html?case=components.thread.composer.pending-mention-float.with-status.phone");
  const pill = page.getByRole("button", { name: "Back to bottom" });
  await expect(pill).toBeVisible();
  await showCard(page);
  const card = (await page.getByTestId("pending-mention-action-strip").boundingBox())!;
  const pillBox = (await pill.boundingBox())!;
  expect(pillBox.y + pillBox.height, "the pill clears the card").toBeLessThanOrEqual(card.y);
  // The line is covered: Back to bottom does not also add its height.
  expect(card.y - (pillBox.y + pillBox.height)).toBeLessThan(20);
  await expect(page.getByTestId("agent-typing-line")).toBeHidden();
});
