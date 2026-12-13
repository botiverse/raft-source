import { expect, test } from "@playwright/test";
import { expectAppliedTagFilterArrowOrder, expectKeyboardReadingOrder, expectToolbarFits, LIST_TOOLBAR_WIDTHS, openListToolbarPage } from "../../fixtures/listToolbar";

// The Tasks page's toolbar gives way by the rule at real widths: at 375 and 420 the scope is a Select, the filters
// a scrolling second line, New task a +. (No task is opened here: 780 stands for the list's width beside an open
// task.)
for (const width of LIST_TOOLBAR_WIDTHS) {
  test(`Tasks toolbar at ${width.name}: fits in at most two lines; one Tab stop, arrow keys in reading order`, async ({ browser, request }) => {
    const { context, page } = await openListToolbarPage(browser, request, width, (seed) => `/s/${seed.server.slug}/tasks?tab=all`);
    try {
      const frame = page.getByTestId("tasks-page-toolbar");
      await expect(frame).toBeVisible();
      await expectToolbarFits(frame, width);
      if (width.viewport.width < 768) {
        await expect(page.getByTestId("tasks-page-scope-select").filter({ visible: true })).toBeVisible();
        await expect(page.getByTestId("tasks-page-new-task")).toHaveAttribute("data-fit-plus", "");
        expect(Math.round((await frame.boundingBox())!.height), "the filters on a second line").toBe(89);
      }
      await expectKeyboardReadingOrder(page, frame);
    } finally {
      await context.close();
    }
  });

  // With a value too (Kirby: the order with and without values): Status applied leads the filters and the toolbar
  // stays one Tab stop; Right goes its trigger → its clear × → Channels & DMs, its tags' × skipped.
  test(`Tasks toolbar at ${width.name}, Status applied: one Tab stop; Right goes trigger, its clear ×, the next filter`, async ({ browser, request }) => {
    const { context, page } = await openListToolbarPage(
      browser, request, width, (seed) => `/s/${seed.server.slug}/tasks?tab=all&status=todo&status=in_progress`,
    );
    try {
      const frame = page.getByTestId("tasks-page-toolbar");
      await expect(frame.getByTestId("tasks-page-filter-status-trigger")).toBeVisible();
      await expectToolbarFits(frame, width);
      await expectKeyboardReadingOrder(page, frame);
      await expectAppliedTagFilterArrowOrder(page, frame, { testId: "tasks-page-filter-status", clearName: "Clear Status", nextName: "Channels & DMs" });
    } finally {
      await context.close();
    }
  });
}
