import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

const artifact = "https://app.raft.build/artifacts/pt_fake-launch-plan";
const refs = ["@Cindy", "#product", "#product:abcdef12", `[plan](${artifact})`, "#41", artifact];

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 844 });
  await page.goto("/visual-testing.html?case=components.message.selection-refs");
  await expect(page.getByRole("link", { name: "Q3 launch plan" }).first()).toBeVisible();
});

function paragraph(page: Page, index: number) {
  return page.locator('[data-message-selectable="true"] p').nth(index);
}

async function select(root: Locator, from: number, to: number) {
  await root.evaluate((el, offsets) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    // Backward native selection, from the final text node to the first.
    getSelection()!.setBaseAndExtent(nodes.at(-1)!, offsets.to, nodes[0]!, offsets.from);
  }, { from, to });
}

async function quote(page: Page) {
  await page.getByRole("toolbar", { name: "Selected text actions" }).getByRole("button", { name: "Quote" }).click();
}

for (const [index, ref] of refs.entries()) {
  test(`composer serializes the selected source around ${ref}`, async ({ page }) => {
    // Includes both pairs of spaces and the intervening Markdown delimiters.
    await select(paragraph(page, index), 6, 2);
    await quote(page);
    await expect.poll(() => page.getByTestId("selection-quote-draft").textContent())
      .toBe(`>   **bold** ${ref}  \n> msg=c1d2e3f4`);
  });
}

test("a partial task label and partial Markdown link label keep their exact endpoints", async ({ page }) => {
  await select(paragraph(page, 4).getByTestId("message-task-ref-badge"), 1, 3);
  await quote(page);
  const draft = page.getByTestId("selection-quote-draft");
  await expect.poll(() => draft.textContent()).toBe("> 41\n> msg=c1d2e3f4");
  await select(paragraph(page, 3).getByText("plan", { exact: true }), 1, 4);
  await quote(page);
  await expect.poll(() => draft.textContent()).toContain("> lan\n> msg=c1d2e3f4");
});

test("part of a resolved Artifact title quotes only those visible letters", async ({ page }) => {
  await select(paragraph(page, 5).getByText("Q3 launch plan", { exact: true }), 3, 9);
  await quote(page);
  await expect.poll(() => page.getByTestId("selection-quote-draft").textContent()).toBe("> launch\n\n");
});

test("retracting a row while the shortcut is open invalidates its captured source", async ({ page }) => {
  await select(paragraph(page, 2), 0, 4);
  const button = page.getByRole("toolbar").getByRole("button", { name: "Quote" });
  await expect(button).toBeVisible();
  await page.locator('[data-message-selectable="true"]').evaluate((body) => body.removeAttribute("data-message-selectable"));
  await button.click();
  await expect(page.getByTestId("selection-quote-draft")).toBeEmpty();
});

test("a range across paragraphs keeps the original blank line", async ({ page }) => {
  const body = page.locator('[data-message-selectable="true"]');
  await body.evaluate((el) => {
    const [mention, channel] = el.querySelectorAll("p");
    const start = mention!.querySelector("strong")!;
    const end = channel!.querySelector("a")!;
    const range = document.createRange();
    range.setStartBefore(start);
    range.setEndAfter(end);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await quote(page);
  await expect.poll(() => page.getByTestId("selection-quote-draft").textContent()).toContain(
    "> **bold** @Cindy  after\n>\n> before  **bold** #product\n> msg=c1d2e3f4",
  );
});

test("selection around a quote preview cannot include its hidden source", async ({ page }) => {
  const p = paragraph(page, 5);
  await p.getByRole("link").evaluate((link) => { link.dataset.quoteReplyPreview = "true"; });
  await select(p, 0, 4);
  // Triple-click refresh is synchronous, including the preview exclusion.
  await p.dispatchEvent("click", { detail: 3 });
  await expect(page.getByRole("toolbar", { name: "Selected text actions" })).toHaveCount(0);
});

test("DOM attributes cannot replace the authored Artifact URL", async ({ page }) => {
  const p = paragraph(page, 5);
  await p.getByRole("link").evaluate((link) => {
    link.setAttribute("href", "https://example.invalid/forged");
    link.dataset.selectScreenshotAuthorLink = "https://example.invalid/forged";
  });
  await select(p, 6, 2);
  await quote(page);
  await expect.poll(() => page.getByTestId("selection-quote-draft").textContent())
    .toBe(`>   **bold** ${artifact}  \n> msg=c1d2e3f4`);
});
