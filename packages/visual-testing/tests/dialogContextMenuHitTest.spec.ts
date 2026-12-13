import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * A context menu closed by a DismissBackdrop (the message menu's pattern), opened inside a raft-ui Dialog (the task
 * dialog's conversation): its items must be what the pointer hits, not the backdrop.
 *
 * The backdrop and the menu are on the same layer (z-popup == z-dialog), so the DOM order decides which is on top.
 * Base UI puts a menu opened in a dialog inside the dialog's portal node; a backdrop portaled to the body came after
 * it and covered it, so hovering an item highlighted nothing and a click on it closed the menu. The fixture page is
 * packages/web/visual-testing/dialog-context-menu (the real SearchChannelContextMenu on a row). Read with the
 * browser's own hit testing (`elementFromPoint`); jsdom has none (the DOM test,
 * packages/web/tests/searchChannelContextMenu.behavior.test.tsx, checks the structure).
 *
 * Run: cd packages/web && pnpm exec playwright test -c playwright.visual-testing.config.ts dialogContextMenuHitTest
 */

async function openMenu(page: Page, inDialog: boolean) {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(`/visual-testing/dialog-context-menu/index.html?dialog=${inDialog ? "1" : "0"}`);
  await page.waitForSelector("html[data-case-ready]");
  await page.getByTestId("case-row").click({ button: "right" });
  const item = page.getByRole("menuitem");
  await expect(item).toBeVisible();
  return item;
}

for (const inDialog of [true, false]) {
  test(`a DismissBackdrop menu's item takes the pointer ${inDialog ? "inside a Dialog" : "on the page"}`, async ({ page }) => {
    const item = await openMenu(page, inDialog);
    const hit = await item.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return { onItem: top !== null && el.contains(top), slot: top?.getAttribute("data-slot") ?? null };
    });
    expect(hit.onItem, `the item, not the dismiss backdrop, is under its centre (hit: ${hit.slot})`).toBe(true);

    await item.hover();
    await expect(item).toHaveAttribute("data-highlighted", "");
    await item.click();
    await expect(page.locator("html")).toHaveAttribute("data-menu-opened", "");
  });
}

test("inside a Dialog, a press outside the menu still closes it on the backdrop, not the dialog", async ({ page }) => {
  await openMenu(page, true);
  await page.mouse.click(5, 5);
  await expect(page.locator("html")).toHaveAttribute("data-menu-closed", "");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-dialog-closed", "1");
});
