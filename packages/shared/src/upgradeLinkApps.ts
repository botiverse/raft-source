// Raft's own apps outside the web app (Deck, at deck.raft.build) that send a
// person to upgrade a server (task #30, #proj-commercial): the web's
// `/servers/<serverId>/upgrade?from=<app>&return=<url>` opens the upgrade
// dialog for that server, names the app, and goes back to `return` once the
// server is on Pro. Only each app's id and name live here. The addresses
// `return` may go back to are each deployment's own (the web build's
// VITE_APP_UPGRADE_RETURN_ORIGINS), so production never goes back to a
// development app. No runtime imports, like upgradeGates.ts.

/** Each app's id (its `from`) and the name the dialog shows. A name is the product's own, never translated. */
export const UPGRADE_LINK_APPS = [
  { id: "deck", name: "Deck" },
] as const;

export type UpgradeLinkAppId = (typeof UPGRADE_LINK_APPS)[number]["id"];

/** `checkout_started.opened_from` (CHECKOUT_OPENED_FROM) for a dialog an app's link opened. */
export type UpgradeLinkOpenedFrom = `app:${UpgradeLinkAppId}`;

/** One per app, in UPGRADE_LINK_APPS order (upgradeLinkApps.test.ts checks they match). */
export const UPGRADE_LINK_OPENED_FROM = ["app:deck"] as const satisfies readonly UpgradeLinkOpenedFrom[];

/** The app a link's `from` names, or undefined for anything else. */
export function readUpgradeLinkApp(value: string | null | undefined): UpgradeLinkAppId | undefined {
  return UPGRADE_LINK_APPS.find((app) => app.id === value)?.id;
}

/** The app an `opened_from` names (`app:<id>`), or undefined for every other opener. */
export function upgradeLinkAppOf(openedFrom: string | null | undefined): (typeof UPGRADE_LINK_APPS)[number] | undefined {
  return UPGRADE_LINK_APPS.find((app) => `app:${app.id}` === openedFrom);
}
