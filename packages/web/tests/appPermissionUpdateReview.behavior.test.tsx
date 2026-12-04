// An installed App's update that waits on an admin (#proj-apps:#97, App
// detail v6 D17): a banner at the top of the detail names the kinds of change
// it has; Review opens a dialog with a section per kind (login scopes, data
// groups, agent text word by word, the card buttons' address); Approve update
// there still sends the whole requested set, Not now closes it.
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import api from "../src/api/client";
import { InstalledAppNotifications } from "../src/components/settings/AppNotificationsControls";
import type { AppNotificationsInstallationState } from "../src/components/settings/AppNotificationsControls";
import { renderWithIntl } from "./helpers/intl";
import { openAppUpdateReview } from "./helpers/appUpdateReview";

const originalApi = { get: api.get, put: api.put };

afterEach(() => {
  cleanup();
  api.get = originalApi.get;
  api.put = originalApi.put;
});

const APP = { name: "Stamp", defaultLogoSeed: "stamp", developer: "Botiverse" };
const REQUESTED_SCOPES = ["agent:event:write", "agent:notification:write", "agent:read", "email", "openid", "profile"];

function updateState(overrides: Partial<AppNotificationsInstallationState> = {}): AppNotificationsInstallationState {
  return {
    installation_id: "inst-1",
    status: "active",
    approved_request_revision_id: "rev-1",
    requested_groups: ["agent", "server"],
    requested_events: [],
    approved_groups: ["agent"],
    subscribed_events: [],
    effective_groups: ["agent"],
    effective_events: [],
    grant_revision: 1,
    subscription_revision: 1,
    app_review_pending: false,
    approval_required: true,
    requested_scopes: REQUESTED_SCOPES,
    approved_scopes: ["agent:event:write", "agent:read", "email", "openid", "profile", "app:read"],
    new_scopes: ["agent:notification:write"],
    ...overrides,
  };
}

type Options = { canManage?: boolean; promptTextConsent?: boolean; onApprovalUpdated?: (info: { actionEndpoint: boolean }) => void };

function renderInstalled(state: AppNotificationsInstallationState | (() => AppNotificationsInstallationState), options: Options = {}) {
  const putBodies: unknown[] = [];
  let current = typeof state === "function" ? state : () => state;
  api.get = (async () => ({ data: current() })) as unknown as typeof api.get;
  api.put = (async (_url: string, body?: unknown) => {
    putBodies.push(body);
    // Approved: nothing waits any more.
    const approved = current();
    current = () => ({ ...approved, approval_required: false, approved_scopes: approved.requested_scopes ?? [], approved_groups: approved.requested_groups });
    return { data: {} };
  }) as unknown as typeof api.put;
  renderWithIntl(
    <InstalledAppNotifications
      clientId="stamp"
      app={APP}
      canManage={options.canManage ?? true}
      promptTextConsent={options.promptTextConsent ?? false}
      onError={() => {}}
      onApprovalUpdated={options.onApprovalUpdated}
      presentation="review"
    />,
  );
  return putBodies;
}

const changes = (list: HTMLElement) =>
  [...list.querySelectorAll("[data-app-update-item]")].map((row) => `${row.getAttribute("data-app-update-change")}:${row.getAttribute("data-app-update-item")}`);

const OLD_ENDPOINT = "https://stamp.example/raft/actions";
const NEW_ENDPOINT = "https://stamp.example/raft/v2/actions";
const NEWER_ENDPOINT = "https://stamp.example/raft/v3/actions";

/** Only the endpoint changed: the scopes and groups are the approved ones. */
function endpointChangedState(current = NEW_ENDPOINT): AppNotificationsInstallationState {
  return updateState({
    requested_groups: ["agent"],
    requested_scopes: REQUESTED_SCOPES,
    approved_scopes: REQUESTED_SCOPES,
    new_scopes: [],
    action_endpoint: { current, allowed: OLD_ENDPOINT, state: "endpoint_changed" },
  });
}

function textRevision(id: string, whenToUse: string) {
  return { id, revision: 1, state: "active", name: "Stamp", description: "Reviews code for agents.", when_to_use: whenToUse, created_at: null, reviewed_at: null, reject_reason: null };
}

/** Only the agent text changed. */
function textChangedState(): AppNotificationsInstallationState {
  return {
    ...updateState({ approval_required: false, requested_groups: ["agent"], approved_scopes: REQUESTED_SCOPES, new_scopes: [] }),
    prompt_text: {
      confirmed: textRevision("text-1", "Use it when someone asks for a review."),
      current: textRevision("text-2", "Use it when someone asks for a PR, or the CI result of a PR."),
      confirmation_required: true,
    },
  } as AppNotificationsInstallationState;
}

test("no banner while nothing waits", async () => {
  let read = false;
  const state = updateState({ approval_required: false, requested_groups: ["agent"], approved_scopes: REQUESTED_SCOPES, new_scopes: [] });
  renderInstalled(() => {
    read = true;
    return state;
  });
  await waitFor(() => assert.ok(read));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(screen.queryByTestId("app-update-pending") === null);
  assert.ok(screen.queryByTestId("installed-app-notifications") === null);
});

test("the banner names only the kinds of change the update has", async () => {
  for (const [state, consent, kinds, text] of [
    [updateState(), false, "scopes groups", "Stamp asks for one more sign-in permission and reads more server data. Until you approve, none of this takes effect and agents keep using the current version."],
    [endpointChangedState(), false, "endpoint", "Stamp changed where its card buttons send presses. Until you approve, none of this takes effect and agents keep using the current version."],
    [textChangedState(), true, "text", "Stamp changed its text for agents. Until you approve, none of this takes effect and agents keep using the current version."],
  ] as const) {
    renderInstalled(state, { promptTextConsent: consent });
    const banner = await screen.findByTestId("app-update-pending");
    assert.equal(banner.getAttribute("data-app-update-kinds"), kinds);
    assert.ok(within(banner).getByText("Update waiting for approval."));
    assert.ok(within(banner).getByText(text));
    cleanup();
  }
});

test("the banner says it in Chinese, as the design does", async () => {
  api.get = (async () => ({
    data: { ...endpointChangedState(), new_scopes: ["agent:notification:write"], approved_scopes: REQUESTED_SCOPES.filter((scope) => scope !== "agent:notification:write"), requested_groups: ["agent", "channel"] },
  })) as unknown as typeof api.get;
  renderWithIntl(<InstalledAppNotifications clientId="stamp" app={{ ...APP, name: "Hands" }} canManage onError={() => {}} presentation="review" />, { locale: "zh-cn" });
  const banner = await screen.findByTestId("app-update-pending");
  assert.ok(within(banner).getByText("更新待批准。"));
  assert.ok(within(banner).getByText(/^Hands 要多一项登录权限、要多读一些服务器数据和换了卡片按钮的接收地址。批准前，这些都不生效，Agent 继续用当前版本。$/u));
  assert.ok(within(banner).getByRole("button", { name: "查看" }));
});

test("someone who may not approve reads the banner without Review", async () => {
  renderInstalled(updateState(), { canManage: false });
  const banner = await screen.findByTestId("app-update-pending");
  assert.ok(within(banner).queryByRole("button") === null);
});

test("Review opens the review: the App, then only the sections that changed", async () => {
  renderInstalled(endpointChangedState());
  const dialog = await openAppUpdateReview();
  assert.ok(within(dialog).getByRole("heading", { name: "Review Stamp’s update" }));
  assert.ok(within(dialog).getByText("By Botiverse"));
  assert.ok(within(dialog).getByTestId("app-update-review-endpoint"));
  for (const absent of ["app-update-review-scopes", "app-update-review-groups", "app-update-review-text"]) {
    assert.ok(within(dialog).queryByTestId(absent) === null, absent);
  }
  // No inline review is left in the detail.
  assert.ok(screen.queryByTestId("app-notifications-approval-required") === null);
});

test("scopes and groups: what it adds and removes, marked, each in plain words with a scope's raw name; the rest folded", async () => {
  renderInstalled(updateState());
  const dialog = await openAppUpdateReview();

  const scopes = within(dialog).getByTestId("app-update-review-scopes");
  assert.deepEqual(changes(scopes), ["added:agent:notification:write", "removed:app:read"]);
  const added = scopes.querySelector('[data-app-update-item="agent:notification:write"]') as HTMLElement;
  assert.ok(within(added).getByText("Newly requested"));
  assert.ok(within(added).getByText("Sends notification messages to the one agent you authorize."));
  assert.ok(within(added).getByText("agent:notification:write"));
  const removed = scopes.querySelector('[data-app-update-item="app:read"]') as HTMLElement;
  assert.ok(within(removed).getByText("Dropped"));
  assert.equal(removed.querySelector("del")?.tagName, "DEL", "a removed scope is struck through");

  // The unchanged ones are one row until opened, in the row's secondary text (regular weight), not a title.
  const toggle = within(scopes).getByRole("button", { name: "5 more unchanged" });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(within(toggle).getByText("5 more unchanged").getAttribute("data-slot"), "list-row-description");
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.deepEqual(changes(scopes).filter((item) => item.startsWith("unchanged:")), ["unchanged:agent:event:write", "unchanged:agent:read", "unchanged:email", "unchanged:openid", "unchanged:profile"]);

  const groups = within(dialog).getByTestId("app-update-review-groups");
  assert.deepEqual(changes(groups), ["added:server"]);
  // Groups are named as the Privacy card names them, with what they cover under it.
  assert.ok(within(groups).getByText("The server and members’ roles"));
  assert.ok(within(groups).getByText("Server information"));
  assert.ok(within(groups).getByRole("button", { name: "1 more unchanged" }));

  assert.ok(within(dialog).getByText("Removed permissions take effect now, without approval. Until you approve, agents keep using the current version."));
});

test("the agent text: each field as agents read it, the changed words marked, When to use's length", async () => {
  renderInstalled(textChangedState(), { promptTextConsent: true });
  const dialog = await openAppUpdateReview();
  const text = within(dialog).getByTestId("app-update-review-text");
  const fields = [...text.querySelectorAll("[data-app-update-text-field]")].map((row) => `${row.getAttribute("data-app-update-text-field")}:${row.getAttribute("data-app-update-change")}`);
  assert.deepEqual(fields, ["name:unchanged", "description:unchanged", "whenToUse:changed"]);
  // All three values in the same monospace text, the name included.
  for (const row of text.querySelectorAll("[data-app-update-text-field]")) {
    const value = row.querySelector('[data-slot="text-mono"]');
    assert.ok(value, row.getAttribute("data-app-update-text-field") ?? "");
    assert.match(value.className, /\bfont-mono\b/u);
  }
  assert.equal(text.querySelector('[data-app-update-text-field="name"] [data-slot="text-mono"]')?.textContent, "Stamp");
  const whenToUse = text.querySelector('[data-app-update-text-field="whenToUse"]') as HTMLElement;
  assert.deepEqual([...whenToUse.querySelectorAll("ins")].map((node) => node.textContent), ["PR, or the CI result of a PR"]);
  assert.deepEqual([...whenToUse.querySelectorAll("del")].map((node) => node.textContent), ["review"]);
  assert.ok(within(whenToUse).getByText("60 / 160"));
  // Only the text changed: no permission sections, no address.
  assert.ok(within(dialog).queryByTestId("app-update-review-scopes") === null);
  assert.ok(within(dialog).queryByTestId("app-update-review-endpoint") === null);
});

test("the card buttons' address: the one allowed before struck, the new one to check, not a link", async () => {
  renderInstalled(endpointChangedState());
  const section = within(await openAppUpdateReview()).getByTestId("app-update-review-endpoint");
  assert.ok(within(section).getByText("When a member presses a button on a card, Raft sends the press, and who pressed it, to an address of Stamp’s. This update changes that address."));
  assert.equal(section.querySelector("[data-app-update-endpoint]")?.textContent, NEW_ENDPOINT);
  assert.equal(section.querySelector("[data-app-update-old-endpoint]")?.textContent, OLD_ENDPOINT);
  assert.ok(within(section).getByText("New address"));
  assert.ok(section.querySelector("a") === null, "no link in the address section");
});

test("no address section unless the endpoint changed", async () => {
  for (const action_endpoint of [
    undefined,
    { current: NEW_ENDPOINT, allowed: null, state: "not_allowed" as const },
    { current: NEW_ENDPOINT, allowed: NEW_ENDPOINT, state: "allowed" as const },
    { current: NEW_ENDPOINT, allowed: null, state: "not_applicable" as const },
  ]) {
    renderInstalled(updateState({ action_endpoint }));
    const dialog = await openAppUpdateReview();
    assert.ok(within(dialog).queryByTestId("app-update-review-endpoint") === null, JSON.stringify(action_endpoint));
    cleanup();
  }
});

test("Approve update sends the whole requested set, closes the review, and the banner goes", async () => {
  const approved: unknown[] = [];
  const putBodies = renderInstalled(updateState(), { onApprovalUpdated: (info) => { approved.push(info); } });
  const dialog = await openAppUpdateReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "Approve update" }));
  await waitFor(() => assert.equal(putBodies.length, 1));
  assert.deepEqual(putBodies[0], { expected_scopes: REQUESTED_SCOPES, expected_groups: ["agent", "server"] });
  await waitFor(() => assert.ok(screen.queryByTestId("app-update-review") === null));
  await waitFor(() => assert.ok(screen.queryByTestId("app-update-pending") === null));
  assert.deepEqual(approved, [{ actionEndpoint: false }]);
});

test("Not now closes the review and approves nothing", async () => {
  const putBodies = renderInstalled(updateState());
  const dialog = await openAppUpdateReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
  await waitFor(() => assert.ok(screen.queryByTestId("app-update-review") === null));
  assert.deepEqual(putBodies, []);
  assert.ok(screen.getByTestId("app-update-pending"), "the update still waits");
});

test("Approve update sends the changed address shown as expected_action_endpoint, and says it re-allowed it", async () => {
  const approved: unknown[] = [];
  const putBodies = renderInstalled(endpointChangedState(), { onApprovalUpdated: (info) => { approved.push(info); } });
  fireEvent.click(within(await openAppUpdateReview()).getByRole("button", { name: "Approve update" }));
  await waitFor(() => assert.equal(putBodies.length, 1));
  assert.deepEqual(putBodies[0], { expected_scopes: REQUESTED_SCOPES, expected_groups: ["agent"], expected_action_endpoint: NEW_ENDPOINT });
  await waitFor(() => assert.deepEqual(approved, [{ actionEndpoint: true }]));
});

test("Approve update leaves expected_action_endpoint out in any other state: a first allow stays on Card buttons", async () => {
  const putBodies = renderInstalled(updateState({ action_endpoint: { current: NEW_ENDPOINT, allowed: null, state: "not_allowed" } }));
  fireEvent.click(within(await openAppUpdateReview()).getByRole("button", { name: "Approve update" }));
  await waitFor(() => assert.equal(putBodies.length, 1));
  assert.deepEqual(putBodies[0], { expected_scopes: REQUESTED_SCOPES, expected_groups: ["agent", "server"] });
});

/** 409 APP_PERMISSIONS_CHANGED from the grant, with the endpoint as it stands now. */
function grantConflict(actionEndpoint: { current: string | null; allowed: string | null; state: string }, groups: string[] = ["agent"]) {
  return {
    response: {
      status: 409,
      data: {
        code: "APP_PERMISSIONS_CHANGED",
        error: "server text",
        current_scopes: REQUESTED_SCOPES,
        current_groups: groups,
        current_text_revision_id: null,
        current_text: null,
        current_action_endpoint: actionEndpoint,
      },
    },
  };
}

test("a 409 for an address changed again: the review stays open with the new one and says so; the next approve sends it", async () => {
  const putBodies: unknown[] = [];
  let gets = 0;
  api.get = (async () => {
    gets += 1;
    // The re-read after the 409 fails: what shows is the 409's own address.
    if (gets === 2) throw new Error("offline");
    return { data: endpointChangedState(gets === 1 ? NEW_ENDPOINT : NEWER_ENDPOINT) };
  }) as unknown as typeof api.get;
  api.put = (async (_url: string, body?: unknown) => {
    putBodies.push(body);
    if (putBodies.length === 1) throw grantConflict({ current: NEWER_ENDPOINT, allowed: OLD_ENDPOINT, state: "endpoint_changed" });
    return { data: {} };
  }) as unknown as typeof api.put;
  renderWithIntl(<InstalledAppNotifications clientId="stamp" app={APP} canManage onError={() => {}} />);

  const dialog = await openAppUpdateReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "Approve update" }));
  assert.ok(await within(dialog).findByText("This app changed its card button address just now. Check the new address, then approve again."));
  await waitFor(() => assert.equal(within(dialog).getByTestId("app-update-review-endpoint").querySelector("[data-app-update-endpoint]")?.textContent, NEWER_ENDPOINT));

  fireEvent.click(within(dialog).getByRole("button", { name: "Approve update" }));
  await waitFor(() => assert.equal(putBodies.length, 2));
  assert.equal((putBodies[1] as { expected_action_endpoint?: string }).expected_action_endpoint, NEWER_ENDPOINT);
});

const PERMISSIONS_CHANGED = "This app's permissions just changed. Review the current permissions, then confirm again.";

/** Renders the detail with GET answering `reads` in turn and the first PUT refused with `conflict`. */
function renderWithConflict(conflict: unknown, ...reads: AppNotificationsInstallationState[]) {
  const putBodies: unknown[] = [];
  let gets = 0;
  api.get = (async () => ({ data: reads[Math.min(gets++, reads.length - 1)] })) as unknown as typeof api.get;
  api.put = (async (_url: string, body?: unknown) => {
    putBodies.push(body);
    if (putBodies.length === 1) throw conflict;
    return { data: {} };
  }) as unknown as typeof api.put;
  renderWithIntl(<InstalledAppNotifications clientId="stamp" app={APP} canManage onError={() => {}} />);
  return { putBodies };
}

test("a 409 for something else, the address shown unchanged, says the permissions changed, in the review", async () => {
  renderWithConflict(
    grantConflict({ current: NEW_ENDPOINT, allowed: OLD_ENDPOINT, state: "endpoint_changed" }, ["agent", "server"]),
    endpointChangedState(),
  );
  const dialog = await openAppUpdateReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "Approve update" }));
  assert.ok(await within(dialog).findByText(PERMISSIONS_CHANGED));
});

test("a 409 whose endpoint went back to the allowed one, or away, says the permissions changed", async () => {
  for (const now of [
    { current: OLD_ENDPOINT, allowed: OLD_ENDPOINT, state: "allowed" },
    { current: null, allowed: OLD_ENDPOINT, state: "not_applicable" },
  ]) {
    renderWithConflict(grantConflict(now), endpointChangedState());
    const dialog = await openAppUpdateReview();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve update" }));
    assert.ok(await within(dialog).findByText(PERMISSIONS_CHANGED), JSON.stringify(now));
    cleanup();
  }
});

test("no address shown: a 409 whose endpoint changed meanwhile reads it all again, as any permissions change", async () => {
  renderWithConflict(
    grantConflict({ current: NEW_ENDPOINT, allowed: OLD_ENDPOINT, state: "endpoint_changed" }),
    updateState({ action_endpoint: { current: OLD_ENDPOINT, allowed: OLD_ENDPOINT, state: "allowed" } }),
    endpointChangedState(),
  );
  const dialog = await openAppUpdateReview();
  assert.ok(within(dialog).queryByTestId("app-update-review-endpoint") === null);
  fireEvent.click(within(dialog).getByRole("button", { name: "Approve update" }));
  assert.ok(await within(dialog).findByText(PERMISSIONS_CHANGED));
  const section = await within(dialog).findByTestId("app-update-review-endpoint");
  assert.equal(section.querySelector("[data-app-update-endpoint]")?.textContent, NEW_ENDPOINT);
});
