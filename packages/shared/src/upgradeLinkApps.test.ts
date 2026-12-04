import assert from "node:assert/strict";
import { CHECKOUT_OPENED_FROM } from "./productEvents";
import { readUpgradeLinkApp, UPGRADE_LINK_APPS, UPGRADE_LINK_OPENED_FROM, upgradeLinkAppOf } from "./upgradeLinkApps";

test("every app that links to the upgrade has its own opened_from, and checkouts accept it", () => {
  assert.deepEqual(UPGRADE_LINK_OPENED_FROM, UPGRADE_LINK_APPS.map((app) => `app:${app.id}`));
  for (const openedFrom of UPGRADE_LINK_OPENED_FROM) {
    assert.ok((CHECKOUT_OPENED_FROM as readonly string[]).includes(openedFrom), openedFrom);
  }
});

test("a link's from names a listed app exactly, and an opened_from names it back", () => {
  assert.equal(readUpgradeLinkApp("deck"), "deck");
  for (const value of [null, undefined, "", "Deck", "deck ", "app:deck", "other"]) {
    assert.equal(readUpgradeLinkApp(value), undefined, String(value));
  }
  assert.deepEqual(upgradeLinkAppOf("app:deck"), { id: "deck", name: "Deck" });
  for (const value of [null, undefined, "deck", "agent_card", "member_request", "app:"]) {
    assert.equal(upgradeLinkAppOf(value), undefined, String(value));
  }
});
