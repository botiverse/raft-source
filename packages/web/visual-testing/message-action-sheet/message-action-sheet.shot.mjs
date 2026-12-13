// Captures the phone message action sheet (390x844, light & dark) from a running vite dev server:
//   node visual-testing/message-action-sheet/message-action-sheet.shot.mjs <baseUrl> <outDir>
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:5199";
const outDir = process.argv[3] ?? "/var/tmp/raft-ubuntu/message-action-sheet-shots";
const VIEWPORT = { width: 390, height: 844 };

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({ args: ["--disable-dev-shm-usage", "--raft-shot-run=message-action-sheet"] });

try {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 2 });
  page.on("pageerror", (error) => console.error("pageerror", error.message));

  for (const mode of ["light", "dark"]) {
    // 1-4: Compact at the actions' own height (at most 66%) for three menus, and Full (82dvh).
    for (const [detent, menu] of [["compact", "own"], ["compact", "other"], ["compact", "readonly"], ["full", "own"]]) {
      await page.goto(`${base}/visual-testing/message-action-sheet/index.html?case=${detent}&menu=${menu}&mode=${mode}`, {
        waitUntil: "networkidle",
      });
      await page.locator("[data-testid='message-action-sheet']").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(350);
      await page.screenshot({ path: `${outDir}/sheet-${detent}-${menu}-390-${mode}.png` });
      console.log("shot", detent, menu, mode);
    }

    // 4: In-sheet morph -> Select text (empty/disabled -> selected/enabled).
    await page.goto(`${base}/visual-testing/message-action-sheet/index.html?case=full&mode=${mode}`, {
      waitUntil: "networkidle",
    });
    await page.locator("[data-testid='message-sheet-select-text']").waitFor({ state: "visible", timeout: 20_000 });
    await page.locator("[data-testid='message-sheet-select-text']").click();
    await page.locator("[data-message-select-text-body='true']").waitFor({ state: "visible", timeout: 10_000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(350);
    await page.screenshot({ path: `${outDir}/sheet-select-text-empty-390-${mode}.png` });
    console.log("shot", "select-text-empty", mode);

    // Highlight a clean mid-sentence passage so Copy & Quote enable and live count renders.
    await page.evaluate(() => {
      const area = document.querySelector("[data-message-select-text-body='true']");
      if (area instanceof HTMLTextAreaElement) {
        area.focus();
        area.setSelectionRange(34, 79);
        area.dispatchEvent(new Event("select", { bubbles: true }));
      }
    });
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${outDir}/sheet-select-text-selected-390-${mode}.png` });
    console.log("shot", "select-text-selected", mode);

    // 5: Tap Back -> morph -> More emojis in the same drawer.
    await page.locator("[data-testid='message-sheet-back']").click();
    await page.locator("[data-message-affordance='reaction-add-any']").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("[data-message-affordance='reaction-add-any']").click();
    await page.locator("[data-testid='message-sheet-emoji-picker']").waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${outDir}/sheet-emoji-picker-390-${mode}.png` });
    console.log("shot", "emoji-picker", mode);
  }
  await page.close();
} finally {
  await browser.close();
}
