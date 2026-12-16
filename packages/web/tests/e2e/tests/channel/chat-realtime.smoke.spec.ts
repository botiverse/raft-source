import { expect, test } from "@playwright/test";
import { loginViaApi } from "../../fixtures/auth";
import { waitForSeedState } from "../../fixtures/seedState";
import { expectTimelineRendered, loadedMessageCount } from "../../fixtures/timeline";

async function measureBottomGap(page: Parameters<typeof test>[0]["page"]) {
  const scroller = page.getByTestId("message-scroller");
  return scroller.evaluate((element) => {
    return Math.max(0, element.scrollHeight - element.scrollTop - element.clientHeight);
  });
}

test("seeded chat loads at the bottom and receives a realtime message", async ({ page, request }) => {
  const seedState = await waitForSeedState();
  const login = await loginViaApi(request, seedState);

  await page.goto(`/s/${seedState.server.slug}`);

  // Any rendered row: other specs post to this channel, so its seeded latest
  // message may be far above the tail (and not mounted).
  await expectTimelineRendered(page);
  // A message:new from another spec can render a row before the first page
  // lands: wait for the page (the seeded channel fills it), then for the
  // view to settle at the bottom, with up to one item height of slack.
  const scroller = page.getByTestId("message-scroller");
  await expect.poll(() => loadedMessageCount(scroller)).toBeGreaterThanOrEqual(50);
  await expect.poll(() => measureBottomGap(page)).toBeLessThan(40);

  const smokeMessage = `Realtime smoke ${Date.now()}`;
  const response = await request.post(`${seedState.urls.api}/api/messages`, {
    headers: {
      Authorization: `Bearer ${login.accessToken}`,
      "X-Server-Id": seedState.server.id,
    },
    data: {
      channelId: seedState.channel.id,
      content: smokeMessage,
    },
  });
  expect(response.ok()).toBeTruthy();

  await expect(page.getByText(smokeMessage)).toBeVisible();
});
