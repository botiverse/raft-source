import assert from "node:assert/strict";
import { fireEvent, screen, waitFor } from "@testing-library/react";

/** Yours, the scope the Apps page opens on: selects it and returns its list. */
export async function openYours(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId("connected-apps-tab-yours"));
  return screen.findByTestId("connected-apps-yours-tab");
}

/** The cover button of an App's card under Yours (the card opens what the App's row opened). */
export function yoursCard(yours: HTMLElement, name?: string): HTMLElement {
  const cards = Array.from(yours.querySelectorAll<HTMLElement>("[data-app-card-open]"));
  const named = name === undefined ? cards : cards.filter((card) => card.getAttribute("aria-label") === name);
  assert.equal(named.length, 1, `expected one card${name ? ` named ${name}` : ""}, got: ${cards.map((card) => card.getAttribute("aria-label")).join(", ")}`);
  return named[0]!;
}

/** The tabs of an App built here's installed detail after Overview (D22): its editor's sections, by topic. */
export type OwnAppEditorTab = "profile" | "access" | "cards" | "sharing";

/**
 * Opens the editor of an App built here from Yours' cards. A card has no
 * Edit button: an App this Server hasn't installed opens its editor dialog
 * from the card itself; one it has installed opens its installed detail,
 * whose tabs after Overview are the editor (D22): `tab` picks one (Profile by
 * default), and its body (`connected-app-own-tab-body`) is returned.
 */
export async function openOwnAppEditor(name?: string, tab: OwnAppEditorTab = "profile"): Promise<HTMLElement> {
  const yours = await openYours();
  await waitFor(() => assert.ok(yours.querySelector("[data-app-card-open]"), "Yours has no card yet"));
  fireEvent.click(yoursCard(yours, name));
  await waitFor(() => assert.ok(
    screen.queryByTestId("connected-app-editor") ?? screen.queryByTestId("connected-app-own-tabs"),
    "the card opened neither the editor nor an installed detail with its tabs",
  ));
  if (screen.queryByTestId("connected-app-own-tabs")) return openOwnAppTab(tab);
  return screen.findByTestId("connected-app-editor");
}

/** In the open detail of an App built here, a tab after Overview: its body, once the editor's form is filled. */
export async function openOwnAppTab(tab: OwnAppEditorTab): Promise<HTMLElement> {
  fireEvent.click(screen.getByTestId(`connected-app-own-tab-${tab}`));
  return waitFor(() => {
    const body = screen.getByTestId("connected-app-own-tab-body");
    assert.equal(body.getAttribute("data-tab"), tab);
    return body;
  });
}
