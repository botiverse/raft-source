import { expect } from "@playwright/test";
import { setScenarioServerFree, test } from "../fixtures/scenario";

/**
 * The upgrade link of Raft's own apps (#proj-commercial task #30, Tenny; Deck
 * side Gogo): Deck sends a person whose server is on Free to
 * `/servers/<serverId>/upgrade?from=deck&return=<Deck address>`. The real
 * bundle opens that server with its upgrade dialog naming Deck: the owner
 * gets the checkout, a member the message to an owner. Going back to Deck
 * after paying needs Stripe and a deployment's Deck origins, so it is the
 * DOM behavior test's (tests/appUpgradeLink.behavior.test.tsx), not this one.
 */
test("an app's upgrade link opens the Free server's upgrade dialog naming the app: the owner pays, a member asks an owner", async ({ page, browser, scenario }) => {
  const { seed, peer } = scenario;
  await setScenarioServerFree(seed);
  const link = `/servers/${seed.server.id}/upgrade?from=deck&return=${encodeURIComponent("https://deck.raft.build/servers/x")}`;

  await page.goto(link);
  const dialog = page.getByTestId("upgrade-dialog");
  await expect(dialog.getByText(`Upgrade ${seed.server.name} to Pro to use Deck`)).toBeVisible();
  await expect(page.getByTestId("upgrade-dialog-checkout")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/s/${seed.server.slug}(/|$)`));

  const member = await browser.newContext({ storageState: { cookies: [], origins: [{
    origin: new URL(seed.urls.web).origin,
    localStorage: [
      { name: "slock_access_token", value: peer.accessToken },
      { name: "slock_refresh_token", value: peer.refreshToken },
      { name: "slock_last_server_slug", value: seed.server.slug },
    ],
  }] } });
  try {
    const memberPage = await member.newPage();
    await memberPage.goto(link);
    await expect(memberPage.getByTestId("upgrade-dialog-ask-owner")).toBeVisible();
    await expect(memberPage.getByTestId("upgrade-dialog-message")).toHaveValue(
      `Could we upgrade ${seed.server.name} to Pro? I'd like to use Deck, and it needs Pro.`,
    );
    await expect(memberPage.getByTestId("upgrade-dialog-checkout")).toHaveCount(0);
  } finally {
    await member.close();
  }
});
