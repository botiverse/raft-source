import { expect, test } from "@playwright/test";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { loginViaApi } from "../../fixtures/auth";
import { waitForSeedState } from "../../fixtures/seedState";
import type { PlaywrightSeedState } from "../../fixtures/seedState";
import { loginWithCredentials } from "../../fixtures/session";

test.use({ viewport: { width: 390, height: 844 } });

// Seeded owner has no machines/agents, so the onboarding setup gate would
// otherwise intercept clicks. Mirrors the back-to-bottom spec helper.
async function dismissOwnerOnboarding(
  request: APIRequestContext,
  seedState: PlaywrightSeedState,
  accessToken: string,
) {
  const response = await request.patch(
    `${seedState.urls.api}/api/servers/${seedState.server.id}/onboarding-settings`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-Server-Id": seedState.server.id,
      },
      data: { setupModalReminderOptOut: true },
    },
  );
  if (!response.ok()) {
    throw new Error(
      `Failed to opt out of onboarding modal: ${response.status()} ${response.statusText()}`,
    );
  }
}

async function centerHitBelongsTo(locator: Locator) {
  return locator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const hit = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    return hit === el || el.contains(hit);
  });
}

function authHeaders(seedState: PlaywrightSeedState, accessToken: string) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "X-Server-Id": seedState.server.id,
  };
}

// Opens a thread of 24 replies, from a cold start at its deep link, at its
// latest reply.
async function openThreadAtTail(page: Page, request: APIRequestContext, label: string) {
  const seedState = await waitForSeedState();
  const login = await loginViaApi(request, seedState);
  await dismissOwnerOnboarding(request, seedState, login.accessToken);

  const headers = {
    Authorization: `Bearer ${login.accessToken}`,
    "X-Server-Id": seedState.server.id,
  };
  const parentContent = `${label} parent ${Date.now()}`;
  const replyPrefix = `${label} reply ${Date.now()}`;

  const parentResponse = await request.post(`${seedState.urls.api}/api/messages`, {
    headers,
    data: { channelId: seedState.channel.id, content: parentContent },
  });
  expect(parentResponse.ok()).toBeTruthy();
  const parentMessage = (await parentResponse.json()) as { id: string };

  for (let index = 0; index < 24; index += 1) {
    const replyResponse = await request.post(
      `${seedState.urls.api}/api/channels/${seedState.channel.id}/threads`,
      {
        headers,
        data: {
          parentMessageId: parentMessage.id,
          content: `${replyPrefix} ${index}`,
        },
      },
    );
    expect(replyResponse.ok()).toBeTruthy();
  }

  const deepUrl = `/s/${seedState.server.slug}/channel/${seedState.channel.id}?thread=${seedState.channel.id}:${parentMessage.id}`;
  await page.goto(deepUrl);

  const threadScroller = page.getByTestId("thread-message-scroller");
  const backButton = page.getByTestId("thread-mobile-back");
  const threadComposer = page.getByPlaceholder("Message thread");
  // Measure the rendered paragraph. An inline quote-source span can own the
  // text without generating a layout box of its own.
  const replyText = (index: number) => `${replyPrefix} ${index}`;
  const reply = (index: number) =>
    threadScroller.getByRole("paragraph").filter({ hasText: new RegExp(`^${replyText(index)}$`) });
  // With no reply to focus, a thread opens at its latest reply (the
  // timeline's initial position: focus, then the remembered row, then the
  // tail). The list is virtualized, so whether the oldest replies are still
  // mounted above the view depends on its overscan, not on the position:
  // assert the tail, then scroll the history explicitly.
  // Two waits, so load time and position fail apart. Loading: with other
  // workers on the one test API, a cold boot's /auth/me and the replies'
  // first page took 5-8 s each, and the first page sometimes came just after
  // a 15 s deadline (the thread then opened at its true bottom). Any reply
  // mounted means the page is in, wherever the list is. Position: then the
  // latest reply must be in view, with the default deadline.
  await expect(
    threadScroller.getByRole("paragraph").filter({ hasText: replyPrefix }).first(),
  ).toBeAttached({ timeout: 45_000 });
  await expect(reply(23)).toBeInViewport();
  await expect(threadComposer).toBeVisible();

  const distanceFromBottom = () =>
    threadScroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

  return { backButton, distanceFromBottom, reply, replyText, seedState, threadComposer, threadScroller };
}

// Reproduces the "notification → deep link → back is a no-op" bug fixed in
// PR #937: cold-starting at a deep URL leaves the browser history stack
// empty, so naive history.back() did nothing. The fix lifts to a semantic
// fallback when the in-app push counter is 0.
//
// Post-rail refactor (#1176): sidebar surfaces moved from `?sidebarTab=...`
// query params to path-based routes. Agent/Human detail now falls back to
// `/members`, Machine detail falls back to `/computers`, and the chat root
// stays at `/s/<slug>`.
test.describe("mobile back from cold-start deep URL", () => {
  test("Activity thread transitions preserve Activity as the one-step Back origin", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 744, height: 1133 });
    const seedState = await waitForSeedState();
    const ownerLogin = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, ownerLogin.accessToken);
    const ownerHeaders = authHeaders(seedState, ownerLogin.accessToken);
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

    const parentResponse = await request.post(`${seedState.urls.api}/api/messages`, {
      headers: ownerHeaders,
      data: {
        channelId: seedState.channel.id,
        content: `activity back parent ${runId}`,
      },
    });
    expect(parentResponse.ok()).toBeTruthy();
    const parentMessage = (await parentResponse.json()) as { id: string };

    const followResponse = await request.post(`${seedState.urls.api}/api/channels/threads/follow`, {
      headers: ownerHeaders,
      data: { parentMessageId: parentMessage.id },
    });
    expect(followResponse.ok()).toBeTruthy();

    const extraLogin = await loginWithCredentials(
      request,
      seedState.urls.api,
      seedState.extraHuman.email,
      seedState.extraHuman.password,
    );
    const replyContent = `activity back reply ${runId}`;
    const replyResponse = await request.post(
      `${seedState.urls.api}/api/channels/${seedState.channel.id}/threads`,
      {
        headers: authHeaders(seedState, extraLogin.accessToken),
        data: {
          parentMessageId: parentMessage.id,
          content: replyContent,
        },
      },
    );
    expect(replyResponse.ok()).toBeTruthy();

    const activityPath = `/s/${seedState.server.slug}/activity`;
    await page.goto(activityPath);
    await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();

    const openActivityThread = async () => {
      const row = page.getByTestId("inbox-row").filter({ hasText: replyContent });
      await expect(row).toBeVisible();
      await row.click();
      await expect(page.getByTestId("thread-mobile-back")).toBeVisible();
      // The thread opens inside Activity (a page pushed over its list), not
      // on the parent channel's chat route.
      await expect(page).toHaveURL(new RegExp(
        `${activityPath}\\?.*thread=${seedState.channel.id}(?:%3A|:)${parentMessage.id}`,
      ));
      await expect.poll(() => new URL(page.url()).searchParams.get("open")).toMatch(/^thread:/);
    };

    // Activity → Thread → Back is one transition, so one Back restores the
    // Activity list instead of merely stripping the thread query in-place.
    await openActivityThread();
    await page.getByTestId("thread-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`${activityPath}$`));
    await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();

    // View in channel replaces the current detail surface. The channel's Back
    // must therefore consume the single Activity→detail PUSH and return to
    // Activity in one click, without reopening the thread as an intermediate.
    await openActivityThread();
    await page.getByTestId("thread-overflow-trigger").click();
    await page.getByTestId("thread-overflow-view-in-channel").click();
    await expect(page).toHaveURL(
      new RegExp(`/channel/${seedState.channel.id}\\?msg=${parentMessage.id}$`),
    );
    await expect(page.getByTestId("thread-mobile-back")).toHaveCount(0);
    await page.getByTestId("chat-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`${activityPath}$`));
    await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();

    // An in-channel thread is the same one-transition contract with a
    // different origin: Thread Back restores that exact channel, not Activity
    // and not the chat root.
    const parentChannelPath = `/s/${seedState.server.slug}/channel/${seedState.channel.id}`;
    await page.goto(`${parentChannelPath}?msg=${parentMessage.id}`);
    const parentCard = page.locator(`#message-${parentMessage.id}`);
    await expect(parentCard).toBeVisible();
    await parentCard.locator('[data-message-affordance="inline-thread-replies"]').click();
    await expect(page.getByTestId("thread-mobile-back")).toBeVisible();
    await page.getByTestId("thread-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`${parentChannelPath}\\?msg=${parentMessage.id}$`));
    await expect(page.getByTestId("thread-mobile-back")).toHaveCount(0);
    expect(await page.evaluate(() => window.history.state?.idx)).toBe(0);
    await page.getByTestId("chat-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/?$`));
    expect(await page.evaluate(() => window.history.state?.idx)).toBe(0);

    // Search's single-click detail is an in-place slot, so its visible Back
    // must close only that slot and preserve the original query/surface.
    const searchPath = `/s/${seedState.server.slug}/search?q=${encodeURIComponent(replyContent)}`;
    await page.goto(searchPath);
    const searchHit = page.getByRole("button", { name: new RegExp(replyContent) }).first();
    await expect(searchHit).toBeVisible();
    await searchHit.click();
    await expect(page.getByTestId("thread-mobile-back")).toBeVisible();
    await page.getByTestId("thread-mobile-back").click();
    await expect.poll(() => {
      const current = new URL(page.url());
      return {
        pathname: current.pathname,
        query: current.searchParams.get("q"),
        open: current.searchParams.get("open"),
        thread: current.searchParams.get("thread"),
      };
    }).toEqual({
      pathname: `/s/${seedState.server.slug}/search`,
      query: replyContent,
      open: null,
      thread: null,
    });
    await expect(page.getByTestId("thread-mobile-back")).toHaveCount(0);
    await expect(page.getByPlaceholder("Search channels, DMs, messages…")).toBeVisible();
  });

  test("channel deep link → back → chat tab root", async ({ page, request }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    const deepUrl = `/s/${seedState.server.slug}/channel/${seedState.channel.id}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("message-scroller")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/channel/${seedState.channel.id}$`));

    await page.getByTestId("chat-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/?$`));
  });

  test("thread deep link → back → parent channel → back → chat tab root", async ({
    page,
    request,
  }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);
    const headers = authHeaders(seedState, login.accessToken);
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

    const parentResponse = await request.post(`${seedState.urls.api}/api/messages`, {
      headers,
      data: {
        channelId: seedState.channel.id,
        content: `mobile back thread parent ${runId}`,
      },
    });
    expect(parentResponse.ok()).toBeTruthy();
    const parentMessage = (await parentResponse.json()) as { id: string };

    const replyResponse = await request.post(
      `${seedState.urls.api}/api/channels/${seedState.channel.id}/threads`,
      {
        headers,
        data: {
          parentMessageId: parentMessage.id,
          content: `mobile back thread reply ${runId}`,
        },
      },
    );
    expect(replyResponse.ok()).toBeTruthy();

    // Cold start with the thread overlay open via the ?thread=... query
    // param — same shape produced by a thread permalink in a notification.
    const deepUrl = `/s/${seedState.server.slug}/channel/${seedState.channel.id}?thread=${seedState.channel.id}:${parentMessage.id}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("thread-mobile-back")).toBeVisible();

    // First back: thread → parent channel (clears ?thread=).
    await page.getByTestId("thread-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/channel/${seedState.channel.id}$`));
    await expect(page.getByTestId("message-scroller")).toBeVisible();
    await expect(page.getByTestId("thread-mobile-back")).toHaveCount(0);

    // Second back: channel → chat tab root. The first hop was a REPLACE so
    // depth is still 0; without the REPLACE-as-no-op rule we'd get stuck
    // here (history.back would unwind into the thread URL).
    await page.getByTestId("chat-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/?$`));
  });

  test("thread history scroll keeps back and composer hit targets reachable", async ({
    page,
    request,
  }) => {
    // 25 seeded messages (20-30 s with other workers on the API), a cold
    // boot and the replies' first load before the scroll checks.
    test.setTimeout(150_000);
    const { backButton, distanceFromBottom, reply, seedState, threadComposer, threadScroller } =
      await openThreadAtTail(page, request, "mobile sheet hit-test");

    // Scroll the history back to the thread's start.
    await threadScroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(reply(0)).toBeInViewport();
    await expect.poll(distanceFromBottom, { timeout: 5000 }).toBeGreaterThan(0);
    await page.evaluate(() => new Promise(requestAnimationFrame));

    expect(await centerHitBelongsTo(backButton)).toBeTruthy();
    expect(await centerHitBelongsTo(threadComposer)).toBeTruthy();

    // And forward again to the latest reply.
    // The list is virtualized: scrollHeight is an estimate until the rows near
    // the tail are measured, so one jump to the (estimated) end can land short
    // of the real bottom, and nothing re-pins an explicit user scroll. Keep
    // scrolling to the current end until the measured layout settles.
    await expect
      .poll(
        () =>
          threadScroller.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
            return el.scrollHeight - el.clientHeight - el.scrollTop;
          }),
        { timeout: 5000 },
      )
      .toBeLessThanOrEqual(1);
    await expect(reply(23)).toBeInViewport();
    await page.evaluate(() => new Promise(requestAnimationFrame));

    expect(await centerHitBelongsTo(backButton)).toBeTruthy();
    expect(await centerHitBelongsTo(threadComposer)).toBeTruthy();

    await threadComposer.click();
    await expect(threadComposer).toBeFocused();
    await threadComposer.fill("hit target smoke");

    await backButton.click();
    await expect(page).toHaveURL(new RegExp(`/channel/${seedState.channel.id}$`));
    await expect(threadScroller).toHaveCount(0);
  });

  // The intermittent reply(0) miss above, made deterministic. While a thread
  // follows its end, a row near the end growing makes the timeline re-pin
  // with a jump to the bottom, which the list replays for a frame. A scroll
  // the reader makes in that frame must end the jump, not be undone by it
  // (raft-ui 0.115.0, raft-design #1609). The scroll is set from a
  // ResizeObserver created after the list's, so it runs in the same frame,
  // right after the list armed the jump.
  test("a history scroll in the frame a tail reply grows stays at the thread's start", async ({
    page,
    request,
  }) => {
    // 25 seeded messages (20-30 s with other workers on the API), a cold
    // boot and the replies' first load before the scroll checks.
    test.setTimeout(150_000);
    const { distanceFromBottom, reply, replyText, threadScroller } = await openThreadAtTail(
      page,
      request,
      "mobile tail-grow scroll",
    );
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

    // In one frame: grow the tail reply, then observe it with a new
    // ResizeObserver. Its first callback comes in that frame's resize
    // notifications, after the list's (created earlier), so the reader's
    // scroll lands right after the list armed its jump to the bottom.
    const scrolledInGrowFrame = await threadScroller.evaluate(
      (scroller, tailText) =>
        new Promise<boolean>((resolve) => {
          const timeout = window.setTimeout(() => resolve(false), 5000);
          requestAnimationFrame(() => {
            const tail = [...scroller.querySelectorAll<HTMLElement>("p")].find(
              (paragraph) => paragraph.textContent === tailText,
            );
            if (!tail) return;
            tail.style.paddingBottom = "480px";
            const observer = new ResizeObserver(() => {
              observer.disconnect();
              scroller.scrollTop = 0;
              window.clearTimeout(timeout);
              resolve(true);
            });
            observer.observe(tail);
          });
        }),
      replyText(23),
    );
    expect(scrolledInGrowFrame).toBe(true);

    await expect(reply(0)).toBeInViewport();
    // And it stays there over the next frames: nothing takes the view back.
    for (let frame = 0; frame < 5; frame += 1) {
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await expect(reply(0)).toBeInViewport({ timeout: 0 });
      expect(await distanceFromBottom()).toBeGreaterThan(0);
    }
  });

  test("tasks thread deep link → back closes thread and preserves task filters", async ({
    page,
    request,
  }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    const creator = `user:${seedState.extraHuman.userId}`;
    const deepUrl =
      `/s/${seedState.server.slug}/tasks?creator=${encodeURIComponent(creator)}` +
      `&thread=${seedState.channel.id}:${seedState.messages.focusMessageId}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("thread-mobile-back")).toBeVisible();

    await page.getByTestId("thread-mobile-back").click();

    await expect(page).toHaveURL(
      new RegExp(`/s/${seedState.server.slug}/tasks\\?creator=${encodeURIComponent(creator)}$`),
    );
    await expect(page.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
    await expect(page.getByTestId("thread-mobile-back")).toHaveCount(0);
  });

  // Agent / Human detail panels always fall back to the Members rail
  // (post-rail refactor). The old `?sidebarTab=members` context-preservation
  // branch went away with the path-based routes.
  test("agent detail deep link → back → members rail", async ({ page, request }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    const deepUrl = `/s/${seedState.server.slug}/agent/${seedState.agent.id}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("agent-mobile-back")).toBeVisible();

    await page.getByTestId("agent-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/members$`));
  });

  test("human detail deep link → back → members rail", async ({ page, request }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    const deepUrl = `/s/${seedState.server.slug}/human/${seedState.extraHuman.userId}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("human-mobile-back")).toBeVisible();

    await page.getByTestId("human-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/members$`));
  });

  // Machine detail falls back to the Computers list it belongs to (on a phone
  // a page the server tab's popover pushes; Settings no longer lists it).
  test("machine detail deep link → back → computers list", async ({ page, request }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    const deepUrl = `/s/${seedState.server.slug}/machine/${seedState.machine.id}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("machine-mobile-back")).toBeVisible();

    await page.getByTestId("machine-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/computers$`));
  });

  // Profile-as-overlay (`?profile=...`) cold-start: previously the back
  // arrow fell back to /members because useMobileBack's hardcoded fallback
  // didn't know it was an overlay. Result: tapping back from a profile
  // permalink jumped past the underlying channel straight to the Members
  // rail, leaving the chat-tab stack with the channel still on top so
  // tapping Home re-opened the channel — an inescapable loop.
  // (#proj-mobile:b1c622e5 stdrc 2026-05-08).
  // Fix: detail panels rendered as overlays pass `onClose` (closeProfile)
  // to useMobileBack as the cold-start fallback so the back arrow closes
  // the overlay and lands on the underlying channel/DM.
  test("profile overlay deep link → back → underlying channel (not /members)", async ({
    page,
    request,
  }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    const deepUrl = `/s/${seedState.server.slug}/channel/${seedState.channel.id}?profile=human:${seedState.extraHuman.userId}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("human-mobile-back")).toBeVisible();

    await page.getByTestId("human-mobile-back").click();
    // Land on the underlying channel, not on the Members rail.
    await expect(page).toHaveURL(
      new RegExp(`/s/${seedState.server.slug}/channel/${seedState.channel.id}$`),
    );
    // Profile overlay should be gone.
    await expect(page.getByTestId("profile-panel")).toHaveCount(0);
  });

  test("agent profile overlay deep link → back → underlying channel (not /members)", async ({
    page,
    request,
  }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    const deepUrl = `/s/${seedState.server.slug}/channel/${seedState.channel.id}?profile=agent:${seedState.agent.id}`;
    await page.goto(deepUrl);
    await expect(page.getByTestId("agent-mobile-back")).toBeVisible();

    await page.getByTestId("agent-mobile-back").click();
    await expect(page).toHaveURL(
      new RegExp(`/s/${seedState.server.slug}/channel/${seedState.channel.id}$`),
    );
    await expect(page.getByTestId("profile-panel")).toHaveCount(0);
  });

  // Standalone /agent/<id> route still falls back to /members — that's
  // the correct semantic parent for a profile that was navigated to by
  // path (e.g. clicking an agent from the Members rail or sidebar drawer),
  // not by overlay. Guards against regressing the cold-start permalink
  // case while preserving the standalone-route behavior covered above.
  test("agent route + profile overlay: in-app back through both", async ({ page, request }) => {
    const seedState = await waitForSeedState();
    const login = await loginViaApi(request, seedState);
    await dismissOwnerOnboarding(request, seedState, login.accessToken);

    // 1. Land on Home.
    await page.goto(`/s/${seedState.server.slug}`);
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/?$`));

    // 2. Click into the channel (in-app push).
    // Use direct nav to keep the test stable across sidebar UI churn —
    // what matters is that we have an in-app push depth before opening
    // the profile overlay.
    await page.goto(`/s/${seedState.server.slug}/channel/${seedState.channel.id}`);
    await expect(page).toHaveURL(
      new RegExp(`/s/${seedState.server.slug}/channel/${seedState.channel.id}$`),
    );

    // 3. Open profile overlay over the channel (search-only push).
    await page.goto(
      `/s/${seedState.server.slug}/channel/${seedState.channel.id}?profile=human:${seedState.extraHuman.userId}`,
    );
    await expect(page.getByTestId("human-mobile-back")).toBeVisible();

    // 4. Back from profile → underlying channel.
    await page.getByTestId("human-mobile-back").click();
    await expect(page).toHaveURL(
      new RegExp(`/s/${seedState.server.slug}/channel/${seedState.channel.id}$`),
    );

    // 5. Back from channel → Home (NOT /members).
    await page.getByTestId("chat-mobile-back").click();
    await expect(page).toHaveURL(new RegExp(`/s/${seedState.server.slug}/?$`));
  });
});
