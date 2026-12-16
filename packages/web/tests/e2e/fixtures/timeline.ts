import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

// The message timeline in a browser test. The virtual timeline mounts only
// the rows near the view, so a message far from it is not in the DOM even
// though it is loaded. Count and wait on what is loaded, not on what is
// mounted.

// How many messages the timeline holds: the virtual timeline says so on its
// scroller (`data-loaded-message-count`).
export async function loadedMessageCount(scroller: Locator): Promise<number> {
  return scroller.evaluate((el) => Number((el as HTMLElement).dataset.loadedMessageCount));
}

// The channel's timeline has rendered its messages. Unlike waiting for one
// known message, this holds wherever that message ended up once other tests
// have posted to the same channel. It says nothing about the socket: rows
// come from the history read, which can answer before the socket connects.
export async function expectTimelineRendered(page: Page, testId = "message-scroller"): Promise<void> {
  const scroller = page.getByTestId(testId);
  await expect(scroller).toBeVisible();
  await expect(scroller.locator("[data-message-id]").first()).toBeVisible();
}

// The page's socket is in its channel rooms (the server's `rooms:joined`,
// which the app flags on `window.__slockRoomsJoined`): a change made from now
// on is pushed to it, until the socket drops (the flag clears only on the next
// connect, so call this on a fresh page, not after a reconnect). Before that, a new message is caught up by the join's
// sync, but a change to a message already loaded (a reaction, an edit) is
// not, so wait for this before making one that the page must show live.
export async function expectRealtimeJoined(page: Page): Promise<void> {
  await page.waitForFunction(
    () => (window as Window & { __slockRoomsJoined?: boolean }).__slockRoomsJoined === true,
    undefined,
    { timeout: 15_000 },
  );
}
