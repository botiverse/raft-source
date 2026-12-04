import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * The expanded composer's live Markdown editor (#triage:#671) in a real
 * Chromium, beside the textarea it replaces. Tenny's conditions in #triage:#668:
 *  - 5: the same keys make the same text in both, byte for byte, and copying
 *    from the editor gives the Markdown source;
 *  - 1: an input method's composition (driven through CDP, as Chinese and
 *    Japanese IMEs and macOS dictation reach the page) commits the same text,
 *    with nothing redrawn under it.
 * Real devices (macOS/Windows IMEs, system dictation) are tested by people
 * before the flag goes on anywhere.
 */
const CASE = "/visual-testing.html?case=components.composer.live-markdown";
const TEXTAREA = '[data-testid="live-markdown-textarea"]';
const EDITOR = '[data-testid="composer-live-markdown"]';

const editorValue = (page: Page) => page.evaluate(() => window.__liveMarkdownValue?.() ?? null);

/** Keys a person types, in a paragraph (Enter in a list item continues the list in the editor, by design). */
async function typeScript(page: Page) {
  await page.keyboard.type("Plan: **ship** it_now_ and `code` (中文)");
  await page.keyboard.press("Enter");
  await page.keyboard.type("> quoted, [link](https://example.com/a_(b))");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("tail");
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("X");
  await page.keyboard.press("End");
  await page.keyboard.type(" ~~done~~ # not a heading");
  // An indented line: Shift+Enter is a plain break (no copied indent), Backspace deletes one character.
  await page.keyboard.press("Enter");
  await page.keyboard.type("    x y");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await page.keyboard.type("    z");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Backspace");
}

/** A composition as an IME makes one: marked text that changes, then the committed characters. */
async function compose(page: Page, steps: string[], commit: string) {
  const cdp = await page.context().newCDPSession(page);
  for (const text of steps) await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await cdp.send("Input.insertText", { text: commit });
  await cdp.detach();
}

test("the same keys make the same text in the textarea and the editor", async ({ page }) => {
  // Wide enough that no line wraps: End and the arrows then move by the text alone in both.
  await page.setViewportSize({ width: 1200, height: 844 });
  await page.goto(CASE);
  await page.locator(TEXTAREA).click();
  await typeScript(page);
  const fromTextarea = await page.locator(TEXTAREA).inputValue();
  await page.locator(EDITOR).click();
  await typeScript(page);
  expect(await editorValue(page)).toBe(fromTextarea);
  expect(fromTextarea).toContain("**ship**");
  expect(fromTextarea).toContain("    x\n y\n   z");
});

test("an input method's compositions commit the same text, next to bold too", async ({ page }) => {
  await page.goto(CASE);
  const run = async (selector: string) => {
    await page.locator(selector).click();
    await page.keyboard.type("**");
    await compose(page, ["z", "zh", "zhong", "中"], "中文");
    await page.keyboard.type("**");
    await compose(page, ["に", "にほ", "日本"], "日本語");
    await page.keyboard.type("。");
  };
  await run(TEXTAREA);
  const fromTextarea = await page.locator(TEXTAREA).inputValue();
  await run(EDITOR);
  expect(await editorValue(page)).toBe(fromTextarea);
  expect(fromTextarea).toBe("**中文**日本語。");
});

test("copying from the editor gives the Markdown source", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${CASE}&sample=1`);
  await page.locator(EDITOR).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(await editorValue(page));
  expect(copied).toContain("Ship **today**, not _tomorrow_.");
});

test("the sample as the editor draws it", async ({ page }, testInfo) => {
  await page.goto(`${CASE}&sample=1`);
  await page.locator(EDITOR).evaluate((el) => (el as HTMLElement).blur());
  const frame = page.locator('[data-testid="live-markdown-frame"]');
  await expect(frame).toContainText("Release notes");
  // Blurred, every mark is hidden: the list markers are bullets and numbers, the bold is bold.
  await expect(frame).not.toContainText("**today**");
  await frame.screenshot({ path: testInfo.outputPath("live-markdown-blurred.png") });
  // The caret in the bold span shows its marks.
  await page.locator(EDITOR).click();
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.locator(".cm-line", { hasText: "Ship" }).click({ position: { x: 60, y: 8 } });
  await frame.screenshot({ path: testInfo.outputPath("live-markdown-caret.png") });
});
