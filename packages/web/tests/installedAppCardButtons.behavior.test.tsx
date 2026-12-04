// The Card buttons row of an installed App's "What it does in Raft" (RFC 076
// §17, #proj-apps:#73; App detail v6) beside Approve update (#wg-apps-ux:#16):
// - a changed endpoint is approved in one place, Approve update, always
//   (#wg-apps-ux:#35; the server refuses an allow of it): the row says it
//   waits there, its switch stays on and turning it off withdraws; an allow
//   whose 409 re-reads `endpoint_changed` closes on that, never Allow again;
// - `onChanged` tells the page an allow or a withdraw went through (so it reads
//   Approve update again), and only then.
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import api from "../src/api/client";
import { ConnectedAppCardButtonsSection, InstalledAppCardButtons } from "../src/features/apps/connected-apps/ConnectedAppCardButtonsSection";
import { renderWithIntl } from "./helpers/intl";

const originalApi = { get: api.get, put: api.put, delete: api.delete };

afterEach(() => {
  cleanup();
  api.get = originalApi.get;
  api.put = originalApi.put;
  api.delete = originalApi.delete;
});

const OLD_ENDPOINT = "https://stamp.example/raft/actions";
const NEW_ENDPOINT = "https://stamp.example/raft/v2/actions";
const NEWER_ENDPOINT = "https://stamp.example/raft/v3/actions";

function cardButtons(fields: Record<string, unknown>) {
  return {
    action_endpoint: NEW_ENDPOINT,
    own_server_actions: null,
    card_buttons: {
      mode: "allow",
      state: "not_allowed",
      in_force: false,
      action_endpoint: NEW_ENDPOINT,
      pending_action_endpoint: null,
      allowed_action_endpoint: null,
      changed_at: null,
      changed_by: null,
      ...fields,
    },
  };
}

const CHANGED = cardButtons({ state: "endpoint_changed", allowed_action_endpoint: OLD_ENDPOINT });
const ALLOWED = cardButtons({ state: "allowed", in_force: true, allowed_action_endpoint: NEW_ENDPOINT, changed_at: "2026-11-20T10:00:00.000Z" });
const NOT_ALLOWED = cardButtons({});

/** GET answers `reads` in turn (the last one again after that). */
function mockReads(...reads: unknown[]) {
  let n = 0;
  api.get = (async () => ({ data: reads[Math.min(n++, reads.length - 1)] })) as unknown as typeof api.get;
}

function renderSection(props: { onChanged?: () => void } = {}) {
  return renderWithIntl(<InstalledAppCardButtons appId="app-1" appName="Stamp" serverName="Acme" {...props} />);
}

const SWITCH = { name: "Card buttons" };

test("a changed endpoint: the row says it waits in Approve update, nothing to allow here, no address; turning it off withdraws", async () => {
  mockReads(CHANGED);
  const puts: unknown[] = [];
  api.put = (async (_url: string, body?: unknown) => { puts.push(body); return { data: {} }; }) as unknown as typeof api.put;
  renderSection();
  await screen.findByText("This update changes where the buttons send presses. Until you approve it, they only open links.");
  assert.ok(screen.getByText("Waiting for update approval"));
  const toggle = screen.getByRole("switch", SWITCH);
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  assert.equal(document.body.textContent?.includes(NEW_ENDPOINT), false);
  fireEvent.click(toggle);
  assert.ok(await screen.findByTestId("connected-app-card-buttons-revoke-confirm"));
  assert.ok(screen.queryByTestId("connected-app-card-buttons-allow-confirm") === null, "no Allow again");
  assert.deepEqual(puts, []);
});

test("the App editor's section (a shared App on its own Server): a changed endpoint points to Approve update and offers Withdraw, never Allow again", async () => {
  const allows: string[] = [];
  let withdrawn = 0;
  renderWithIntl(
    <ConnectedAppCardButtonsSection
      read={{ kind: "view", view: { mode: "allow", state: "endpoint_changed", actionEndpoint: NEW_ENDPOINT, pendingActionEndpoint: null, allowedActionEndpoint: OLD_ENDPOINT, changedAt: null, changedBy: null } }}
      appName="Stamp"
      serverName="Acme"
      onAllow={async (endpoint) => { allows.push(endpoint); return { kind: "allowed" }; }}
      onWithdraw={async () => { withdrawn += 1; }}
    />,
  );
  await screen.findByText("The App changed this address. Approve it in Approve update on the App's page; until then its buttons only open links.");
  assert.ok(screen.queryByRole("button", { name: "Allow again" }) === null);
  assert.ok(screen.queryByRole("button", { name: "Allow card buttons to run actions" }) === null);
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  fireEvent.click(await screen.findByTestId("connected-app-card-buttons-revoke-confirm"));
  await waitFor(() => assert.equal(withdrawn, 1));
  assert.deepEqual(allows, []);
});

test("a first allow stays here", async () => {
  mockReads(NOT_ALLOWED);
  renderSection();
  fireEvent.click(await screen.findByRole("switch", SWITCH));
  assert.ok(await screen.findByText("Allow card buttons to run actions?"));
});

async function allowFromSwitch() {
  fireEvent.click(await screen.findByRole("switch", SWITCH));
  fireEvent.click(await screen.findByTestId("connected-app-card-buttons-allow-confirm"));
}

test("onChanged: after an allow that went through", async () => {
  let changed = 0;
  mockReads(NOT_ALLOWED, ALLOWED);
  const puts: unknown[] = [];
  api.put = (async (_url: string, body?: unknown) => { puts.push(body); return { data: {} }; }) as unknown as typeof api.put;
  renderSection({ onChanged: () => { changed += 1; } });
  await allowFromSwitch();
  await waitFor(() => assert.equal(changed, 1));
  assert.deepEqual(puts, [{ action_endpoint: NEW_ENDPOINT }]);
});

test("onChanged: not when the allow found nothing to allow, or an endpoint changed meanwhile", async () => {
  let changed = 0;
  // Nothing to allow any more: the read after shows no endpoint.
  mockReads(NOT_ALLOWED, cardButtons({ state: "no_endpoint", action_endpoint: null }));
  api.put = (async () => { throw { response: { status: 409, data: { code: "OWN_SERVER_ACTIONS_NO_ENDPOINT" } } }; }) as unknown as typeof api.put;
  renderSection({ onChanged: () => { changed += 1; } });
  await allowFromSwitch();
  // No endpoint, nothing on its cards to press: the row goes.
  await waitFor(() => assert.ok(screen.queryByTestId("connected-app-card-buttons-row") === null));
  assert.equal(changed, 0);
  cleanup();

  // Changed meanwhile: the dialog stays open on the new address.
  mockReads(NOT_ALLOWED, cardButtons({ action_endpoint: NEWER_ENDPOINT }));
  api.put = (async () => { throw { response: { status: 409, data: { code: "OWN_SERVER_ACTIONS_ENDPOINT_CHANGED" } } }; }) as unknown as typeof api.put;
  renderSection({ onChanged: () => { changed += 1; } });
  await allowFromSwitch();
  await waitFor(() => assert.ok(document.querySelector("[data-card-buttons-changed-meanwhile]") !== null, "the changed-meanwhile warning"));
  assert.equal(changed, 0);
  cleanup();

  // Allowed by someone else meanwhile, then changed by the App: Approve update approves it, so the dialog closes on
  // the row as it is now (waiting there), with no changed-meanwhile offer to allow it again.
  mockReads(NOT_ALLOWED, CHANGED);
  api.put = (async () => { throw { response: { status: 409, data: { code: "OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED" } } }; }) as unknown as typeof api.put;
  renderSection({ onChanged: () => { changed += 1; } });
  await allowFromSwitch();
  await screen.findByText("Waiting for update approval");
  await waitFor(() => assert.ok(screen.queryByTestId("connected-app-card-buttons-allow-confirm") === null, "the dialog closed"));
  assert.ok(document.querySelector("[data-card-buttons-changed-meanwhile]") === null);
  assert.equal(changed, 0);
});

test("onChanged: after a withdraw that went through, not after one that failed", async () => {
  let changed = 0;
  mockReads(ALLOWED, NOT_ALLOWED);
  let fail = true;
  api.delete = (async () => {
    if (fail) throw new Error("offline");
    return { data: {} };
  }) as unknown as typeof api.delete;
  renderSection({ onChanged: () => { changed += 1; } });

  fireEvent.click(await screen.findByRole("switch", SWITCH));
  fireEvent.click(await screen.findByTestId("connected-app-card-buttons-revoke-confirm"));
  await screen.findByText("Couldn't save this change. Try again.");
  assert.equal(changed, 0);

  fail = false;
  fireEvent.click(await screen.findByTestId("connected-app-card-buttons-revoke-confirm"));
  await waitFor(() => assert.equal(changed, 1));
});
