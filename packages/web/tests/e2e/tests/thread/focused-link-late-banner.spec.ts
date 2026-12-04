import { expect } from "@playwright/test";
import type { Locator } from "@playwright/test";
import { test, seedThreadWindow } from "../../fixtures/scenario";
import { expectThreadFocusedWindow } from "../../fixtures/readiness";

interface ReplyBox {
  top: number;
  bottom: number;
  viewTop: number;
  viewBottom: number;
  clientHeight: number;
  /** scrollTop less the scrollTop that centres the reply, as far as the content lets it. */
  offCentre: number;
}

/** The reply's box against the scroller's, once the layout has held still for three frames; null while it moves. */
async function settledReplyBox(scroller: Locator, messageId: string): Promise<ReplyBox | null> {
  return scroller.evaluate(async (element, id) => {
    let previous = "";
    let stable = 0;
    let box = null as null | ReplyBox;
    for (let frame = 0; frame < 4; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const row = element.querySelector<HTMLElement>(`[data-timeline-message-id="${id}"]`);
      if (!row) return null;
      const view = element.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const centred = Math.max(0, Math.min(element.scrollHeight - element.clientHeight,
        element.scrollTop + (rect.top + rect.bottom - view.top - view.bottom) / 2));
      box = {
        top: rect.top, bottom: rect.bottom, viewTop: view.top, viewBottom: view.bottom,
        clientHeight: element.clientHeight, offCentre: element.scrollTop - centred,
      };
      const state = `${element.scrollTop}:${element.scrollHeight}:${element.clientHeight}:${rect.top}`;
      stable = state === previous ? stable + 1 : 0;
      previous = state;
    }
    return stable === 3 ? box : null;
  }, messageId);
}

test.describe("focused thread link, landing banner arriving late", () => {
  // #triage:#650: a link opened from outside Raft centres the linked reply, then the "Open this message in
  // Raft Desktop?" banner arrives (shown after its own /auth/me read) and shortens the timeline from the
  // top. Until the reader scrolls, the timeline keeps the reply where it put it, so it stays in view.
  test("keeps the linked reply in view when the banner shortens the timeline after it was placed", async ({ page, scenario }) => {
    const seeded = await seedThreadWindow(scenario.seed);

    // The app's own /auth/me read goes through; the banner gate's read (the next one) waits until the reply
    // is placed, so the banner always lands after it: the order CI hit in 3 of 7 runs, every time. The gate
    // reads only once the app's read has signed the user in (authStore), so the first read is always the
    // app's; a retried app read would wait too, which slows the test but cannot make it pass falsely.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let authReads = 0;
    let heldReads = 0;
    await page.route(/\/api\/auth\/me(?:\?|$)/, async (route) => {
      authReads += 1;
      if (authReads > 1) {
        heldReads += 1;
        await released;
      }
      await route.continue();
    });

    // No referrer: a landing from outside Raft, which the banner offers to open in Raft Desktop.
    await page.goto(`/s/${scenario.seed.server.slug}/channel/${scenario.seed.channel.id}`
      + `?thread=${scenario.seed.channel.id}:${seeded.parentId}&msg=${seeded.newerReplyId}`);
    await expectThreadFocusedWindow(page, seeded.newerReplyId);
    const scroller = page.getByTestId("thread-message-scroller");
    const banner = page.getByTestId("desktop-app-link-banner");

    const placed: { box: ReplyBox | null } = { box: null };
    await expect.poll(async () => {
      placed.box = await settledReplyBox(scroller, seeded.newerReplyId);
      return placed.box !== null && Math.abs(placed.box.offCentre) <= 2;
    }, { timeout: 5000, message: "the link opens with its reply centred, before the banner" }).toBe(true);
    const before = placed.box!;
    await expect(banner, "the banner waits for its /auth/me read").toHaveCount(0);
    expect(heldReads, "the banner's /auth/me read is the one held").toBeGreaterThan(0);

    release();
    await expect(banner, "the banner arrives once its /auth/me read answers").toBeVisible();

    await expect.poll(async () => {
      const box = await settledReplyBox(scroller, seeded.newerReplyId);
      if (!box) return "settling";
      if (box.clientHeight >= before.clientHeight) return `timeline not shorter (${box.clientHeight} >= ${before.clientHeight})`;
      if (box.top < box.viewTop - 1 || box.bottom > box.viewBottom + 1) {
        return `reply ${box.top}..${box.bottom} outside the view ${box.viewTop}..${box.viewBottom}`;
      }
      // Where the timeline put it: centred, as it opened (a reply short of the centre stays clamped to an end).
      if (Math.abs(box.offCentre) > 2) return `reply ${box.offCentre}px off centre`;
      return "in view";
    }, { timeout: 5000, message: "the linked reply stays wholly in view, centred, after the banner shortens the timeline" }).toBe("in view");
  });
});
