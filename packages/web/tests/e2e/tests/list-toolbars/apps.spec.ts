import { expect, test } from "@playwright/test";
import { expectKeyboardReadingOrder, expectToolbarFits, LIST_TOOLBAR_WIDTHS, openListToolbarPage } from "../../fixtures/listToolbar";

// Apps: Yours / Discover are the toolbar's scope, then the search, the scope's one filter (Yours: where the App came
// from; Discover: its Category), one toolbar item, and Add App, the primary action, last
// (a + once the filters have their own line). The head holds the title alone.
for (const width of LIST_TOOLBAR_WIDTHS) {
  test(`Apps toolbar at ${width.name}: fits in at most two lines; one Tab stop, arrow keys in reading order`, async ({ browser, request }) => {
    const { context, page } = await openListToolbarPage(browser, request, width, (seed) => `/s/${seed.server.slug}/apps`);
    try {
      const frame = page.getByTestId("connected-apps-filters");
      // The scope's counts widen it, so what gives way changes once they are in: the toolbar is measured after
      // them. Yours' is final once the page counts its Apps (the head's count); Discover's once the listings'
      // total is read. Before, Discover's count could land mid-test and turn the scope into its Select under the
      // arrow keys (#triage:#741).
      await expect(page.getByTestId("apps-page-count")).toBeAttached();
      await expect(page.getByTestId("connected-apps-tab-discover-count")).toBeAttached();
      await expectToolbarFits(frame, width);
      await expect(page.getByRole("tablist")).toHaveCount(0);
      // The scope is in the toolbar, as its segmented control or, once that no longer fits, its Select (at 420 with
      // both counts in); which one shows is the toolbar's rule, not this test's.
      await expect(page.getByTestId("connected-apps-tabs").or(page.getByTestId("connected-apps-scope-select")).filter({ visible: true })).toBeVisible();
      const addApp = frame.getByTestId("register-app-menu-trigger");
      await expect(addApp).toBeVisible();
      await expect(addApp).toHaveAccessibleName("Add app");
      if (width.viewport.width < 768) await expect(addApp).toHaveAttribute("data-fit-plus", "");
      await expectKeyboardReadingOrder(page, frame);
    } finally {
      await context.close();
    }
  });
}
