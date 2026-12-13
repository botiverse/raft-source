import { expect, test } from "@playwright/test";
import { expectAppliedTagFilterArrowOrder, expectKeyboardReadingOrder, expectToolbarFits, LIST_TOOLBAR_WIDTHS, openListToolbarPage } from "../../fixtures/listToolbar";

// The search's filters: no search field of their own, one line at every width, the strip filling it and scrolling.
for (const width of LIST_TOOLBAR_WIDTHS) {
  test(`Search filters at ${width.name}: one line; one Tab stop, arrow keys in reading order`, async ({ browser, request }) => {
    const { context, page } = await openListToolbarPage(browser, request, width, (seed) => `/s/${seed.server.slug}/search?q=Seed`);
    try {
      const frame = page.locator("[data-slot=search-shell-filters]");
      await expectToolbarFits(frame, width, { search: false });
      expect(Math.round((await frame.boundingBox())!.height)).toBe(width.viewport.width >= 768 && !width.touch ? 44 : 49);
      await expectKeyboardReadingOrder(page, frame);
    } finally {
      await context.close();
    }
  });

  // With a value too (Kirby: the order with and without values): Scope applied is still one Tab stop for the
  // toolbar, and Right goes its trigger → its clear × → Channel, its tags' × skipped.
  test(`Search filters at ${width.name}, Scope applied: one Tab stop; Right goes trigger, its clear ×, the next filter`, async ({ browser, request }) => {
    const { context, page } = await openListToolbarPage(
      browser, request, width, (seed) => `/s/${seed.server.slug}/search?q=Seed&scope=humans&scope=agents`,
    );
    try {
      const frame = page.locator("[data-slot=search-shell-filters]");
      await expect(frame.getByTestId("search-filter-scope-trigger")).toBeVisible();
      await expectToolbarFits(frame, width, { search: false });
      await expectKeyboardReadingOrder(page, frame);
      await expectAppliedTagFilterArrowOrder(page, frame, { testId: "search-filter-scope", clearName: "Clear Scope", nextName: "Open channel filter" });
    } finally {
      await context.close();
    }
  });
}
