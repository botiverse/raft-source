import "./helpers/domSetup";

// Settings › IM bridges › Feishu (design "飞书 bridge MVP" 1.1-1.3): an owner
// or admin builds the app, enters its credentials (write-only: the inputs are
// emptied the moment they are sent, whatever the answer), adds the callback
// URL and waits for Feishu to verify it, replaces credentials and disconnects
// through a confirmation. A member reads the connection without its
// credentials. The card's steps and client are in feishuBridgeSetup.test.ts.
import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, test, vi } from "vitest";
import type { FeishuBridgeProvisioningResponse } from "@botiverse/raft-shared";
import { FeishuBridgeCard } from "../src/components/settings/FeishuBridgeCard";
import type { FeishuBridgeProvisioningClient } from "../src/components/settings/feishuBridgeProvisioningApi";
import { renderWithIntl } from "./helpers/intl";

const REGISTRATION_ID = "5b0c7a52-9a35-4d55-8d3e-3f3f6e0c1a01";
const CALLBACK_URL = "https://api.example.test/api/im-bridges/feishu/events/endpoint-1";

type Connection = NonNullable<FeishuBridgeProvisioningResponse["connection"]>;

function answer(viewer: "manager" | "member", connection: Partial<Connection> | null): FeishuBridgeProvisioningResponse {
  return {
    protocolVersion: 1,
    viewer,
    connection: connection === null ? null : {
      registrationId: REGISTRATION_ID,
      appId: "cli_test01",
      tenantName: "Acme",
      installState: "active",
      connectionEpoch: 1,
      callbackUrl: viewer === "manager" ? CALLBACK_URL : null,
      callbackVerifiedAt: null,
      credentials: viewer === "manager"
        ? (["feishu_app_secret", "feishu_encrypt_key", "feishu_verification_token"] as const).map((purpose) => ({
          purpose, set: true, updatedAt: "2026-12-02T03:00:00.000Z", awaitingVerification: false,
        }))
        : [],
      ...connection,
    },
    pairs: [],
  };
}

function fakeClient(first: FeishuBridgeProvisioningResponse, missingScopes: string[] = [], unsentFiles: Array<{ deliveryId: string; raftChannelId: string; files: number; since: string }> = []): FeishuBridgeProvisioningClient & { [K in keyof FeishuBridgeProvisioningClient]: ReturnType<typeof vi.fn> } {
  return {
    load: vi.fn(async () => first),
    outboundNotes: vi.fn(async () => ({ missingScopes, unsentFiles })),
    connect: vi.fn(),
    replaceCredentials: vi.fn(),
    disconnect: vi.fn(),
    listChats: vi.fn(),
    listDeliveries: vi.fn(async () => ({ deliveries: [], nextAfter: null })),
    decideDelivery: vi.fn(),
  };
}

function refusal(status: number, code: string, headers: Record<string, string> = {}): AxiosError {
  const error = new AxiosError("refused", "ERR_BAD_REQUEST");
  error.response = { status, statusText: "", headers, config: { headers: new AxiosHeaders() }, data: { ok: false, code, error: "server sentence" } };
  return error;
}

const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const type = (id: string, value: string) => fireEvent.change(input(id), { target: { value } });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test("an admin builds the app, enters credentials that leave the inputs once sent, and waits for the callback check", async () => {
  const client = fakeClient(answer("manager", null));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);

  // Step 1: the checklist (8.4), with the scopes and events as written in Feishu.
  const build = await screen.findByTestId("feishu-bridge-step-build");
  assert.ok(within(build).getByText("im:message.group_msg"));
  assert.ok(within(build).getByText("im.chat.disbanded_v1"));
  // ② inbound: the read scope is listed, with what it is used for and what it is not.
  assert.ok(within(build).getByText("im:message:readonly"));
  // ③: the reaction scope (the bot adds and takes back its own reactions).
  assert.ok(within(build).getByText("im:message.reactions:write_only"));
  // ③: Feishu reactions in Raft (the read scope and its two events).
  assert.ok(within(build).getByText("im:message.reactions:read"));
  assert.ok(within(build).getByText("im.message.reaction.created_v1"));
  assert.ok(within(build).getByText("im.message.reaction.deleted_v1"));
  const readScope = within(build).getByTestId("feishu-bridge-read-scope").textContent ?? "";
  assert.match(readScope, /download the images and files in messages the bot receives/u);
  assert.match(readScope, /recall events/u);
  assert.match(readScope, /does not use it to read chat history/u);
  fireEvent.click(within(build).getByRole("button", { name: "Continue" }));

  // Step 2: the data notice under the button opens what Raft stores (6.4).
  const form = screen.getByTestId("feishu-bridge-step-credentials");
  assert.ok(screen.queryByTestId("feishu-bridge-data-facts") === null, "absent");
  fireEvent.click(within(screen.getByTestId("feishu-bridge-data-notice")).getByRole("button", { name: "What Raft stores" }));
  assert.ok(screen.getByTestId("feishu-bridge-data-facts"));

  // Checked on submit: nothing is sent while a field is wrong.
  type("feishu-bridge-app-id", "app_1");
  fireEvent.click(within(form).getByRole("button", { name: "Connect Feishu" }));
  assert.ok(within(form).getByText("An App ID starts with cli_ followed by letters and digits."));
  assert.equal(client.connect.mock.calls.length, 0);

  let settle!: (value: FeishuBridgeProvisioningResponse) => void;
  client.connect.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
  type("feishu-bridge-app-id", "cli_a1b2");
  type("feishu-bridge-app-secret", "secret-value-1");
  type("feishu-bridge-encrypt-key", "encrypt-value-1");
  type("feishu-bridge-verification-token", "token-value-1");
  assert.equal(input("feishu-bridge-app-secret").type, "password");
  fireEvent.click(within(form).getByRole("button", { name: "Connect Feishu" }));
  assert.deepEqual(client.connect.mock.calls[0]?.[0], {
    appId: "cli_a1b2", appSecret: "secret-value-1", encryptKey: "encrypt-value-1", verificationToken: "token-value-1",
  });
  // Emptied while the request is still out; the App ID is not a secret and stays.
  assert.equal(input("feishu-bridge-app-secret").value, "");
  assert.equal(input("feishu-bridge-encrypt-key").value, "");
  assert.equal(input("feishu-bridge-verification-token").value, "");
  assert.equal(input("feishu-bridge-app-id").value, "cli_a1b2");

  // Step 3: the callback URL to copy, and the wait for Feishu's check.
  await act(async () => settle(answer("manager", {})));
  const callback = await screen.findByTestId("feishu-bridge-step-callback");
  assert.equal(within(callback).getByTestId("feishu-bridge-callback-url").textContent, CALLBACK_URL);
  assert.ok(within(callback).getByText("Waiting for Feishu to verify the callback URL…"));
  assert.ok(within(callback).getByRole("button", { name: "Copy callback URL" }));

  // Check again reads the state; verified, the card shows the connection.
  client.load.mockResolvedValue(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }));
  fireEvent.click(within(callback).getByRole("button", { name: "Check again" }));
  await waitFor(() => assert.ok(screen.queryByTestId("feishu-bridge-step-callback") === null, "absent"));
  const details = screen.getByTestId("feishu-bridge-connection");
  assert.ok(within(details).getByText("Organization"));
  assert.ok(within(details).getByText("Acme"));
  assert.ok(within(details).getByText("Verified"));
  assert.ok(within(details).getByTestId("feishu-bridge-credential-feishu_app_secret").textContent?.startsWith("Set · Updated"));
  // Nothing the person typed is on the page.
  assert.ok(!document.body.textContent?.includes("secret-value-1"));
});

test("a refused connect shows Raft's sentence for the code and keeps the secrets out of the inputs", async () => {
  const client = fakeClient(answer("manager", null));
  client.connect.mockRejectedValue(refusal(409, "feishu_app_already_registered"));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  type("feishu-bridge-app-id", "cli_a1b2");
  type("feishu-bridge-app-secret", "secret-value-2");
  type("feishu-bridge-encrypt-key", "encrypt-value-2");
  type("feishu-bridge-verification-token", "token-value-2");
  fireEvent.click(screen.getByRole("button", { name: "Connect Feishu" }));
  const error = await screen.findByTestId("feishu-bridge-error");
  assert.equal(error.textContent, "This Feishu app is already used by another Raft server. Create a new Feishu app for this server.");
  assert.ok(!document.body.textContent?.includes("server sentence"));
  assert.equal(input("feishu-bridge-app-secret").value, "");
});

test("replacing credentials sends only what was filled in; disconnecting asks first and then says what to do in Feishu", async () => {
  const verified = answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" });
  const client = fakeClient(verified);
  client.replaceCredentials.mockResolvedValue(verified);
  client.disconnect.mockResolvedValue(answer("manager", null));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);

  fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
  const replace = screen.getByTestId("feishu-bridge-replace");
  assert.equal(input("feishu-bridge-replace-app-secret").placeholder, "Set. Leave empty to keep it");
  fireEvent.click(within(replace).getByRole("button", { name: "Replace credentials" }));
  assert.ok(within(replace).getByText("Fill in at least one credential to replace."));
  type("feishu-bridge-replace-encrypt-key", "encrypt-value-3");
  fireEvent.click(within(replace).getByRole("button", { name: "Replace credentials" }));
  // The connection the form was opened for, and only what was filled in.
  assert.deepEqual(client.replaceCredentials.mock.calls[0], [
    { registrationId: REGISTRATION_ID, connectionEpoch: 1 },
    { appSecret: "", encryptKey: "encrypt-value-3", verificationToken: "" },
  ]);
  await waitFor(() => assert.ok(screen.queryByTestId("feishu-bridge-replace") === null, "absent"));

  fireEvent.click(screen.getByTestId("feishu-bridge-disconnect"));
  const dialog = await screen.findByRole("alertdialog");
  assert.ok(within(dialog).getByText("Disconnect Feishu?"));
  assert.equal(client.disconnect.mock.calls.length, 0);
  fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect Feishu" }));
  await waitFor(() => assert.equal(client.disconnect.mock.calls.length, 1));
  assert.deepEqual(client.disconnect.mock.calls[0]?.[0], { registrationId: REGISTRATION_ID, connectionEpoch: 1 });
  const done = await screen.findByTestId("feishu-bridge-disconnected");
  assert.ok(within(done).getByText(/reset the App Secret, Encrypt Key and Verification Token/u));
  // Back to the start, for a new connection.
  assert.ok(screen.getByTestId("feishu-bridge-step-build"));
});

test("an install Feishu no longer accepts asks for the current App Secret", async () => {
  const client = fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z", installState: "reauth_required" }));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  const banner = await screen.findByTestId("feishu-bridge-reauth");
  fireEvent.click(within(banner).getByRole("button", { name: "Replace credentials" }));
  assert.ok(screen.getByTestId("feishu-bridge-replace"));
});

test("② a connection Feishu refused an upload for a missing scope tells the owner which scope to add; none, no Status", async () => {
  const client = fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }), ["im:resource"]);
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  const scopes = await screen.findByTestId("feishu-bridge-missing-scopes");
  assert.match(scopes.textContent ?? "", /Feishu app is missing a permission/u);
  assert.ok(within(scopes).getByTestId("feishu-bridge-missing-scope-im:resource"));
  cleanup();
  renderWithIntl(<FeishuBridgeCard canManage client={fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }))} />);
  await screen.findByTestId("feishu-bridge-connection");
  assert.ok(screen.queryByTestId("feishu-bridge-status") === null, "no Status block");
  cleanup();
  // A member's card never asks.
  const member = fakeClient(answer("member", {}), ["im:resource"]);
  renderWithIntl(<FeishuBridgeCard client={member} />);
  await screen.findByTestId("feishu-bridge-connection");
  assert.equal(member.outboundNotes.mock.calls.length, 0);
});

test("② files given up lately are counted for the owner; none, no row", async () => {
  const unsent = [
    { deliveryId: "11111111-1111-4111-8111-111111111111", raftChannelId: "22222222-2222-4222-8222-222222222222", files: 2, since: "2026-12-02T03:05:00.000Z" },
    { deliveryId: "33333333-3333-4333-8333-333333333333", raftChannelId: "22222222-2222-4222-8222-222222222222", files: 1, since: "2026-12-02T03:06:00.000Z" },
  ];
  renderWithIntl(<FeishuBridgeCard canManage client={fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }), [], unsent)} />);
  const banner = await screen.findByTestId("feishu-bridge-unsent-files");
  assert.match(banner.textContent ?? "", /3 files from the last 7 days/u);
  assert.ok(screen.queryByTestId("feishu-bridge-missing-scopes") === null);
  cleanup();
  renderWithIntl(<FeishuBridgeCard canManage client={fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }))} />);
  await screen.findByTestId("feishu-bridge-connection");
  assert.ok(screen.queryByTestId("feishu-bridge-unsent-files") === null, "no row");
});

test("② inbound: a connection Feishu refused a download for a missing read scope says files from Feishu aren't coming in, and why the scope is safe", async () => {
  const client = fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }), ["im:message:readonly"]);
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  const scopes = await screen.findByTestId("feishu-bridge-missing-scopes");
  const line = within(scopes).getByTestId("feishu-bridge-missing-scope-im:message:readonly").textContent ?? "";
  assert.match(line, /Images and files sent in Feishu show in Raft as unavailable/u);
  assert.match(line, /never to read chat history/u);
  assert.ok(within(scopes).queryByTestId("feishu-bridge-missing-scope-im:resource") === null);
  cleanup();
  // Both missing: both lines, each naming its own scope.
  renderWithIntl(<FeishuBridgeCard canManage client={fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }), ["im:resource", "im:message:readonly"])} />);
  const both = await screen.findByTestId("feishu-bridge-missing-scopes");
  assert.ok(within(both).getByTestId("feishu-bridge-missing-scope-im:resource"));
  assert.ok(within(both).getByTestId("feishu-bridge-missing-scope-im:message:readonly"));
});

test("a member reads the connection without its credentials or any control", async () => {
  const client = fakeClient(answer("member", {}));
  renderWithIntl(<FeishuBridgeCard canManage={false} client={client} />);
  const details = await screen.findByTestId("feishu-bridge-connection");
  assert.ok(within(details).getByText("cli_test01"));
  assert.ok(screen.queryByTestId("feishu-bridge-credential-feishu_app_secret") === null, "absent");
  assert.ok(screen.queryByTestId("feishu-bridge-step-callback") === null, "absent");
  assert.ok(screen.queryByTestId("feishu-bridge-connection-actions") === null, "absent");
  assert.ok(screen.getByText("View only"));
});

test("a member of a server not yet connected sees who can connect it", async () => {
  const client = fakeClient(answer("member", null));
  renderWithIntl(<FeishuBridgeCard canManage={false} client={client} />);
  assert.ok(await screen.findByText("This server isn't connected to Feishu yet. A server owner or admin can connect it."));
  assert.ok(screen.queryByTestId("feishu-bridge-step-build") === null, "absent");
});

test("a read that answers after Disconnect never shows the old connection again", async () => {
  const client = fakeClient(answer("manager", {}));
  client.disconnect.mockResolvedValue(answer("manager", null));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  const callback = await screen.findByTestId("feishu-bridge-step-callback");

  // A check goes out and is still unanswered when the admin disconnects.
  const checks: Array<(value: FeishuBridgeProvisioningResponse) => void> = [];
  client.load.mockImplementation(() => new Promise((resolve) => { checks.push(resolve); }));
  fireEvent.click(within(callback).getByRole("button", { name: "Check again" }));
  fireEvent.click(screen.getByTestId("feishu-bridge-disconnect"));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disconnect Feishu" }));
  await screen.findByTestId("feishu-bridge-disconnected");
  // The check overlapped the change, so a fresh read follows it.
  await waitFor(() => assert.equal(checks.length, 2));

  await act(async () => checks[0]!(answer("manager", {})));
  await act(async () => checks[1]!(answer("manager", null)));
  assert.ok(screen.queryByTestId("feishu-bridge-step-callback") === null, "the late read is dropped");
  assert.ok(screen.getByTestId("feishu-bridge-step-build"));
});

test("a stale form reads the state again; a reconnect clears the disconnect notice", async () => {
  const verified = answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" });
  const client = fakeClient(verified);
  client.replaceCredentials.mockRejectedValue(refusal(409, "feishu_state_changed"));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
  type("feishu-bridge-replace-app-secret", "secret-value-4");
  const loadsBefore = client.load.mock.calls.length;
  client.load.mockResolvedValue(answer("manager", null));
  fireEvent.click(within(screen.getByTestId("feishu-bridge-replace")).getByRole("button", { name: "Replace credentials" }));
  const error = await screen.findByTestId("feishu-bridge-error");
  assert.equal(error.textContent, "The Feishu connection changed while you were editing it. Refresh and try again.");
  // Read again by itself: another admin disconnected, so the card is back at the start.
  await waitFor(() => assert.ok(client.load.mock.calls.length > loadsBefore));
  await screen.findByTestId("feishu-bridge-step-build");
  assert.ok(screen.queryByTestId("feishu-bridge-replace") === null, "the old form is gone");
});

test("too many attempts: says when to try again and keeps the button off until then", async () => {
  const client = fakeClient(answer("manager", null));
  client.connect.mockRejectedValue(refusal(429, "feishu_credentials_rate_limited", { "retry-after": "120" }));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  type("feishu-bridge-app-id", "cli_a1b2");
  type("feishu-bridge-app-secret", "s");
  type("feishu-bridge-encrypt-key", "k");
  type("feishu-bridge-verification-token", "t");
  fireEvent.click(screen.getByRole("button", { name: "Connect Feishu" }));
  const error = await screen.findByTestId("feishu-bridge-error");
  assert.equal(error.textContent, "Too many requests. Try again in 2 minutes.");
  assert.ok((screen.getByRole("button", { name: "Connect Feishu" }) as HTMLButtonElement).disabled, "blocked until Retry-After");
});

test("connecting again after a disconnect drops the old disconnect notice", async () => {
  const verified = answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" });
  const client = fakeClient(verified);
  client.disconnect.mockResolvedValue(answer("manager", null));
  client.connect.mockResolvedValue(answer("manager", {}));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByTestId("feishu-bridge-disconnect"));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disconnect Feishu" }));
  await screen.findByTestId("feishu-bridge-disconnected");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  type("feishu-bridge-app-id", "cli_a1b2");
  type("feishu-bridge-app-secret", "s");
  type("feishu-bridge-encrypt-key", "k");
  type("feishu-bridge-verification-token", "t");
  fireEvent.click(screen.getByRole("button", { name: "Connect Feishu" }));
  await screen.findByTestId("feishu-bridge-step-callback");
  assert.ok(screen.queryByTestId("feishu-bridge-disconnected") === null, "notice dropped");
});

test("a Disconnect confirmation belongs to the connection it was opened on", async () => {
  const first = answer("manager", {});
  const client = fakeClient(first);
  client.disconnect.mockResolvedValue(answer("manager", null));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  await screen.findByTestId("feishu-bridge-step-callback");
  // Reads wait (15 s) rather than hang, so the checks behind them go on.
  assert.deepEqual(client.load.mock.calls[0]?.[0], { timeoutMs: 15_000 });

  fireEvent.click(screen.getByTestId("feishu-bridge-disconnect"));
  assert.ok(await screen.findByRole("alertdialog"));
  // While it is open, the automatic check (the window regaining focus) reads a new connection of
  // this server (B: another admin disconnected and reconnected).
  const second = answer("manager", { registrationId: "0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6", appId: "cli_second" });
  client.load.mockResolvedValue(second);
  fireEvent.focus(window);
  await waitFor(() => assert.ok(screen.queryByRole("alertdialog") === null, "the confirmation for A closes"));
  const changed = screen.getByTestId("feishu-bridge-connection-changed");
  assert.equal(changed.textContent, "The Feishu connection just changed. Check it before you disconnect.");
  assert.equal(client.disconnect.mock.calls.length, 0);

  // Disconnecting B takes its own confirmation, and names B.
  fireEvent.click(screen.getByTestId("feishu-bridge-disconnect"));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disconnect Feishu" }));
  await waitFor(() => assert.equal(client.disconnect.mock.calls.length, 1));
  assert.deepEqual(client.disconnect.mock.calls[0]?.[0], { registrationId: second.connection!.registrationId, connectionEpoch: 1 });
});

test("a read begun while a change is out never brings back the state before it", async () => {
  const client = fakeClient(answer("manager", {}));
  let finishDisconnect!: (value: FeishuBridgeProvisioningResponse) => void;
  client.disconnect.mockImplementation(() => new Promise((resolve) => { finishDisconnect = resolve; }));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  const callback = await screen.findByTestId("feishu-bridge-step-callback");
  fireEvent.click(screen.getByTestId("feishu-bridge-disconnect"));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Disconnect Feishu" }));

  // The disconnect is out; a check starts now and reads the database before the disconnect commits.
  const checks: Array<(value: FeishuBridgeProvisioningResponse) => void> = [];
  client.load.mockImplementation(() => new Promise((resolve) => { checks.push(resolve); }));
  fireEvent.click(within(callback).getByRole("button", { name: "Check again" }));
  await act(async () => finishDisconnect(answer("manager", null)));
  await screen.findByTestId("feishu-bridge-disconnected");
  await waitFor(() => assert.equal(checks.length, 2, "a fresh read after the change"));
  await act(async () => checks[0]!(answer("manager", {})));
  await act(async () => checks[1]!(answer("manager", null)));
  assert.ok(screen.queryByTestId("feishu-bridge-step-callback") === null, "the earlier snapshot is dropped");
  assert.ok(screen.queryByTestId("feishu-bridge-connection-actions") === null);
});

test("a change refused for want of authority hides the controls and reads what this person may see", async () => {
  const client = fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }));
  client.replaceCredentials.mockRejectedValue(refusal(403, "feishu_bridge_not_authorized"));
  let answerRead!: (value: FeishuBridgeProvisioningResponse) => void;
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
  type("feishu-bridge-replace-app-secret", "secret-value-5");
  client.load.mockImplementation(() => new Promise((resolve) => { answerRead = resolve; }));
  fireEvent.click(within(screen.getByTestId("feishu-bridge-replace")).getByRole("button", { name: "Replace credentials" }));
  await screen.findByTestId("feishu-bridge-demoted");
  // At once: no form, no credential states, no controls, while the new read is out.
  assert.ok(screen.queryByTestId("feishu-bridge-replace") === null, "form gone");
  assert.ok(screen.queryByTestId("feishu-bridge-credential-feishu_app_secret") === null, "credentials gone");
  assert.ok(screen.queryByTestId("feishu-bridge-connection-actions") === null, "controls gone");
  await act(async () => answerRead(answer("member", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" })));
  assert.ok(screen.getByText("View only"));
});

test("a status read refused for want of access drops the connection, its forms and an open confirmation", async () => {
  for (const code of ["feishu_bridge_not_authorized", "not_server_member"]) {
    const client = fakeClient(answer("manager", {}));
    const view = renderWithIntl(<FeishuBridgeCard canManage client={client} />);
    await screen.findByTestId("feishu-bridge-step-callback");
    fireEvent.click(screen.getByTestId("feishu-bridge-disconnect"));
    assert.ok(await screen.findByRole("alertdialog"));
    client.load.mockRejectedValue(refusal(403, code));
    fireEvent.focus(window);
    await screen.findByTestId("feishu-bridge-access-lost");
    assert.ok(screen.queryByRole("alertdialog") === null, `${code}: the confirmation closes`);
    assert.ok(screen.queryByTestId("feishu-bridge-callback-url") === null, `${code}: no callback URL`);
    assert.ok(screen.queryByTestId("feishu-bridge-connection") === null, `${code}: no connection details`);
    assert.equal(client.disconnect.mock.calls.length, 0);
    view.unmount();
  }
});

test("reads apply in the order they started: an older answer arriving last never restores a manager's controls", async () => {
  // Step 3: focus checks run, and Replace credentials is offered.
  const waiting = answer("manager", {});
  const client = fakeClient(waiting);
  client.replaceCredentials.mockRejectedValue(refusal(409, "feishu_state_changed"));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
  type("feishu-bridge-replace-app-secret", "secret-value-6");

  const answers: Array<(value: FeishuBridgeProvisioningResponse) => void> = [];
  client.load.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
  // The read after the refused change starts first...
  fireEvent.click(within(screen.getByTestId("feishu-bridge-replace")).getByRole("button", { name: "Replace credentials" }));
  await waitFor(() => assert.equal(answers.length, 1));
  // ...a focus check starts after it and answers first: this person is a member now.
  fireEvent.focus(window);
  await waitFor(() => assert.equal(answers.length, 2));
  await act(async () => answers[1]!(answer("member", {})));
  assert.ok(screen.getByText("View only"));
  // The older read answers last, as a manager: dropped.
  await act(async () => answers[0]!(waiting));
  assert.ok(screen.getByText("View only"));
  assert.ok(screen.queryByTestId("feishu-bridge-connection-actions") === null, "no manager controls come back");
});

test("a change's own answer never brings the manager parts back after a read showed the person was demoted", async () => {
  // Step 3, so focus checks run while the Replace is out.
  const waiting = answer("manager", {});
  const client = fakeClient(waiting);
  let finishReplace!: (value: FeishuBridgeProvisioningResponse) => void;
  client.replaceCredentials.mockImplementation(() => new Promise((resolve) => { finishReplace = resolve; }));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
  type("feishu-bridge-replace-encrypt-key", "encrypt-value-7");
  fireEvent.click(within(screen.getByTestId("feishu-bridge-replace")).getByRole("button", { name: "Replace credentials" }));

  // While the PUT is out, a focus check learns this person is a member now.
  client.load.mockResolvedValue(answer("member", {}));
  fireEvent.focus(window);
  await screen.findByTestId("feishu-bridge-demoted");
  assert.equal(screen.getByTestId("feishu-bridge-demoted").textContent?.includes("You can no longer manage this Feishu connection."), true);
  // The PUT then answers with a manager's snapshot: the demotion stands, and a fresh read follows.
  const readsBefore = client.load.mock.calls.length;
  await act(async () => finishReplace(waiting));
  await waitFor(() => assert.ok(client.load.mock.calls.length > readsBefore, "a read after the change"));
  assert.ok(screen.getByText("View only"));
  assert.ok(screen.queryByTestId("feishu-bridge-callback-url") === null, "no callback URL");
  assert.ok(screen.queryByTestId("feishu-bridge-credential-feishu_app_secret") === null, "no credential states");
  assert.ok(screen.queryByTestId("feishu-bridge-connection-actions") === null, "no controls");
});

test("a read that overlapped a change still counts when it says the person lost access", async () => {
  for (const outcome of ["member", "refused"] as const) {
    const waiting = answer("manager", {});
    const client = fakeClient(waiting);
    let finishReplace!: (value: FeishuBridgeProvisioningResponse) => void;
    client.replaceCredentials.mockImplementation(() => new Promise((resolve) => { finishReplace = resolve; }));
    const view = renderWithIntl(<FeishuBridgeCard canManage client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
    type("feishu-bridge-replace-encrypt-key", "encrypt-value-8");
    fireEvent.click(within(screen.getByTestId("feishu-bridge-replace")).getByRole("button", { name: "Replace credentials" }));
    // A focus check starts during the PUT and answers after it.
    let answerCheck!: (value: FeishuBridgeProvisioningResponse) => void;
    let refuseCheck!: (error: unknown) => void;
    client.load.mockImplementation(() => new Promise((resolve, reject) => { answerCheck = resolve; refuseCheck = reject; }));
    fireEvent.focus(window);
    await waitFor(() => assert.ok(answerCheck, "check out"));
    await act(async () => finishReplace(waiting));
    if (outcome === "member") {
      await act(async () => answerCheck(answer("member", {})));
      assert.ok(screen.getByText("View only"), "member: the demotion counts");
      assert.ok(screen.queryByTestId("feishu-bridge-connection-actions") === null);
    } else {
      await act(async () => refuseCheck(refusal(403, "feishu_bridge_not_authorized")));
      assert.ok(screen.getByTestId("feishu-bridge-access-lost"), "refused: the connection is gone");
      assert.ok(screen.queryByTestId("feishu-bridge-connection") === null);
    }
    view.unmount();
  }
});

test("a change refused for authority shows the member view with a closable notice, not the error", async () => {
  const verified = answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" });
  const client = fakeClient(verified);
  client.replaceCredentials.mockRejectedValue(refusal(403, "feishu_bridge_not_authorized"));
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  fireEvent.click(await screen.findByRole("button", { name: "Replace credentials" }));
  type("feishu-bridge-replace-app-secret", "secret-value-9");
  client.load.mockResolvedValue(answer("member", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }));
  fireEvent.click(within(screen.getByTestId("feishu-bridge-replace")).getByRole("button", { name: "Replace credentials" }));
  const notice = await screen.findByTestId("feishu-bridge-demoted");
  assert.ok(screen.queryByTestId("feishu-bridge-error") === null, "no error banner");
  fireEvent.click(within(notice).getByRole("button", { name: "Close" }));
  assert.ok(screen.queryByTestId("feishu-bridge-demoted") === null, "closed");
  assert.ok(screen.getByText("View only"));
});

// F6d: the Feishu deliveries that wait on a person (F5b's list, owner or admin), apart by what is known of them,
// and the decisions on them, each pinned to the head as the person saw it (peng, Kirby #74).
const VERIFIED = { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" };
const CHANNEL_ID = "6a1f0b0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b";
const delivery = (n: number, kind: "awaiting_authorization" | "outcome_unknown" | "failed", extra: Record<string, unknown> = {}) => ({
  deliveryId: `${String(n).padStart(8, "0")}-0000-4000-8000-00000000d000`,
  bindingId: "7b2e1c1d-2d3e-4f40-9b0c-1d2e3f4a5b6c",
  bindingEpoch: 3,
  raftChannelId: CHANNEL_ID,
  kind,
  since: "2026-12-02T03:00:00.000Z",
  providerAttempts: kind === "awaiting_authorization" ? 0 : 1,
  leaseGeneration: 1,
  reason: null,
  retryRequested: false,
  skipRequested: false,
  ...extra,
});
const page = (deliveries: ReturnType<typeof delivery>[], nextAfter: string | null = null) => ({ deliveries, nextAfter });
const CHANNELS = [{ id: CHANNEL_ID, name: "launch" }];
const deliveryRow = (n: number) => screen.getByTestId(`feishu-bridge-delivery-${String(n).padStart(8, "0")}-0000-4000-8000-00000000d000`);

test("deliveries: the three kinds apart, each with what can be done; nothing waits, no section", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockResolvedValue(page([delivery(1, "outcome_unknown"), delivery(2, "awaiting_authorization"), delivery(3, "failed", { skipRequested: true })]));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await screen.findByText("Feishu deliveries that need attention");
  assert.ok(screen.getByText("Not sent, awaiting authorization (1)"));
  assert.ok(screen.getByText("Sent, outcome unknown (1)"));
  assert.ok(screen.getByText("Failed (1)"));
  assert.ok(within(deliveryRow(1)).getByText("#launch"));
  // Never sent: it goes out by itself; only Skip. A decision already made: its buttons are off.
  assert.ok(within(deliveryRow(2)).queryByRole("button", { name: "Send again" }) === null);
  assert.ok(within(deliveryRow(2)).getByRole("button", { name: "Skip" }));
  // A decision already recorded takes the buttons' place.
  assert.ok(within(deliveryRow(3)).getByText("Will skip"));
  assert.ok(within(deliveryRow(3)).queryByRole("button") === null, "no buttons on a decided row");

  cleanup();
  const quiet = fakeClient(answer("manager", VERIFIED));
  renderWithIntl(<FeishuBridgeCard canManage client={quiet} channels={CHANNELS} />);
  await waitFor(() => assert.ok(quiet.listDeliveries.mock.calls.length > 0));
  assert.ok(screen.queryByTestId("feishu-bridge-deliveries") === null);
  // A member never reads it.
  cleanup();
  const member = fakeClient(answer("member", VERIFIED));
  renderWithIntl(<FeishuBridgeCard canManage={false} client={member} channels={CHANNELS} />);
  await screen.findByText("View only");
  assert.equal(member.listDeliveries.mock.calls.length, 0);
});

test("deliveries: a page can be empty and still have a next one; pages add up, each delivery once", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockImplementation(async (after: string | null) => (after === null
    ? page([], "cursor-1")
    : after === "cursor-1" ? page([delivery(1, "failed")], "cursor-2") : page([delivery(1, "failed"), delivery(2, "failed")])));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await screen.findByTestId("feishu-bridge-deliveries-none-yet");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByText("Failed (1)");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByText("Failed (2)");
  assert.deepEqual(client.listDeliveries.mock.calls.map((call) => call[0]), [null, "cursor-1", "cursor-2"]);
  assert.ok(screen.queryByRole("button", { name: "Load more" }) === null, "no cursor left");
});

test("deliveries: Retry and Skip send exactly the head shown, each with only its own acknowledgment, then read again", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  const head = delivery(1, "outcome_unknown", { providerAttempts: 2, leaseGeneration: 4 });
  client.listDeliveries.mockResolvedValue(page([head]));
  client.decideDelivery.mockResolvedValue(undefined);
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  fireEvent.click(within(await waitFor(() => deliveryRow(1))).getByRole("button", { name: "Send again" }));
  const retryDialog = await screen.findByRole("alertdialog");
  assert.ok(within(retryDialog).getByText("If an earlier attempt reached Feishu, the group will show this message twice."));
  const readsBefore = client.listDeliveries.mock.calls.length;
  fireEvent.click(within(retryDialog).getByRole("button", { name: "Send again" }));
  await waitFor(() => assert.equal(client.decideDelivery.mock.calls.length, 1));
  assert.deepEqual(client.decideDelivery.mock.calls[0], ["retry", head]);
  await waitFor(() => assert.ok(client.listDeliveries.mock.calls.length > readsBefore, "read again"));

  fireEvent.click(within(deliveryRow(1)).getByRole("button", { name: "Skip" }));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Skip" }));
  await waitFor(() => assert.equal(client.decideDelivery.mock.calls.length, 2));
  assert.deepEqual(client.decideDelivery.mock.calls[1], ["skip", head]);
});

test("deliveries: the client posts the strict bodies F5b takes", async () => {
  const { createFeishuBridgeProvisioningClient } = await import("../src/components/settings/feishuBridgeProvisioningApi");
  const post = vi.fn(async () => ({ data: { ok: true } }));
  const get = vi.fn(async () => ({ data: page([delivery(1, "failed")], "a|b") }));
  const http = { get, post, put: vi.fn(), delete: vi.fn() };
  const api = createFeishuBridgeProvisioningClient(http);
  const head = delivery(1, "failed", { providerAttempts: 3, leaseGeneration: 2 });
  await api.decideDelivery("retry", head);
  await api.decideDelivery("skip", head);
  const shown = { deliveryId: head.deliveryId, bindingId: head.bindingId, bindingEpoch: 3, expectedProviderAttempts: 3, expectedKind: "failed", expectedLeaseGeneration: 2 };
  assert.deepEqual(post.mock.calls, [
    ["/im-bridges/feishu/provisioning/deliveries/retry", { ...shown, duplicateRiskAcknowledged: true }],
    ["/im-bridges/feishu/provisioning/deliveries/skip", { ...shown, dataLossAcknowledged: true }],
  ]);
  assert.equal((await api.listDeliveries("a|b")).nextAfter, "a|b");
  // A page read must settle (a deadline, as the card's own read); a decision's POST has none (its outcome would be uncertain).
  assert.deepEqual(get.mock.calls, [["/im-bridges/feishu/provisioning/deliveries?after=a%7Cb", { timeout: 15_000 }]]);
});

test("deliveries: a confirmation closes when its head changes under it (a new pair epoch), and a 409 says so and reads again", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockResolvedValue(page([delivery(1, "outcome_unknown")]));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  fireEvent.click(within(await waitFor(() => deliveryRow(1))).getByRole("button", { name: "Skip" }));
  await screen.findByRole("alertdialog");
  // The pair was paused and resumed elsewhere: the next read shows the head at a new epoch.
  client.listDeliveries.mockResolvedValue(page([delivery(1, "outcome_unknown", { bindingEpoch: 5 })]));
  fireEvent.focus(window);
  await screen.findByTestId("feishu-bridge-delivery-changed");
  await waitFor(() => assert.ok(screen.queryByRole("alertdialog") === null));
  assert.equal(client.decideDelivery.mock.calls.length, 0, "nothing sent for the old head");

  // Opened again at the new epoch; the server finds it moved on once more: said, and read again.
  fireEvent.click(within(deliveryRow(1)).getByRole("button", { name: "Skip" }));
  client.decideDelivery.mockRejectedValue(refusal(409, "feishu_state_changed"));
  const readsBefore = client.listDeliveries.mock.calls.length;
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Skip" }));
  await waitFor(() => assert.deepEqual(client.decideDelivery.mock.calls[0], ["skip", delivery(1, "outcome_unknown", { bindingEpoch: 5 })]));
  await screen.findByText("This delivery changed. Check the list and choose again.");
  await waitFor(() => assert.ok(client.listDeliveries.mock.calls.length > readsBefore));
});

test("deliveries: refused for authority, the list and its confirmation go, and a page that answers late never brings them back", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockResolvedValue(page([delivery(1, "failed")], "cursor-1"));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await waitFor(() => deliveryRow(1));
  // "Load more" is out when a fresh read of the list is refused: this person no longer manages it.
  let answerPage!: (value: ReturnType<typeof page>) => void;
  client.listDeliveries.mockImplementationOnce(() => new Promise((resolve) => { answerPage = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  client.listDeliveries.mockRejectedValue(refusal(403, "feishu_bridge_not_authorized"));
  client.load.mockResolvedValue(answer("member", VERIFIED));
  fireEvent.focus(window);
  await screen.findByText("View only");
  assert.ok(screen.getByTestId("feishu-bridge-demoted"));
  assert.ok(screen.queryByTestId("feishu-bridge-deliveries") === null);
  await act(async () => answerPage(page([delivery(2, "failed")])));
  assert.ok(screen.queryByTestId("feishu-bridge-deliveries") === null, "the late page is dropped");

  // A decision refused for authority: the card stops managing and reads again.
  cleanup();
  const other = fakeClient(answer("manager", VERIFIED));
  other.listDeliveries.mockResolvedValue(page([delivery(1, "failed")]));
  other.decideDelivery.mockRejectedValue(refusal(403, "feishu_bridge_not_authorized"));
  renderWithIntl(<FeishuBridgeCard canManage client={other} channels={CHANNELS} />);
  fireEvent.click(within(await waitFor(() => deliveryRow(1))).getByRole("button", { name: "Send again" }));
  const readsBefore = other.load.mock.calls.length;
  other.load.mockResolvedValue(answer("member", VERIFIED));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Send again" }));
  await screen.findByTestId("feishu-bridge-demoted");
  assert.ok(screen.queryByTestId("feishu-bridge-deliveries") === null);
  await waitFor(() => assert.ok(other.load.mock.calls.length > readsBefore, "the card reads again"));
});

test("deliveries: a confirmation is dropped once the row shows someone else's decision, and never comes back with a page read again", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockResolvedValue(page([delivery(1, "outcome_unknown")]));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  fireEvent.click(within(await waitFor(() => deliveryRow(1))).getByRole("button", { name: "Skip" }));
  await screen.findByRole("alertdialog");
  // Another admin asked for a retry meanwhile: the skip can't be confirmed on top of it.
  client.listDeliveries.mockResolvedValue(page([delivery(1, "outcome_unknown", { retryRequested: true })]));
  fireEvent.focus(window);
  await screen.findByTestId("feishu-bridge-delivery-changed");
  await waitFor(() => assert.ok(screen.queryByRole("alertdialog") === null, "closed"));
  assert.ok(within(deliveryRow(1)).getByText("Will send again"));
  assert.equal(client.decideDelivery.mock.calls.length, 0);

  // Opened from the second page; a fresh read shows the first page only; the second page loaded again.
  cleanup();
  const other = fakeClient(answer("manager", VERIFIED));
  other.listDeliveries.mockImplementation(async (after: string | null) => (after === null ? page([delivery(1, "failed")], "c1") : page([delivery(2, "failed")])));
  renderWithIntl(<FeishuBridgeCard canManage client={other} channels={CHANNELS} />);
  fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
  fireEvent.click(within(await waitFor(() => deliveryRow(2))).getByRole("button", { name: "Skip" }));
  await screen.findByRole("alertdialog");
  fireEvent.focus(window);
  await waitFor(() => assert.ok(screen.queryByTestId("feishu-bridge-delivery-00000002-0000-4000-8000-00000000d000") === null, "back to the first page"));
  assert.ok(screen.queryByRole("alertdialog") === null, "the confirmation went with its row");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await waitFor(() => deliveryRow(2));
  assert.ok(screen.queryByRole("alertdialog") === null, "it does not open again by itself");
});

test("deliveries: a fresh first page takes paging over from a Load more still out", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockResolvedValue(page([delivery(1, "failed")], "c1"));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  await waitFor(() => deliveryRow(1));
  let answerOld!: (value: ReturnType<typeof page>) => void;
  client.listDeliveries.mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByRole("button", { name: "Loading…" });
  client.listDeliveries.mockImplementation(async (after: string | null) => (after === null ? page([delivery(1, "failed")], "c2") : page([delivery(3, "failed")])));
  fireEvent.focus(window);
  const more = await screen.findByRole("button", { name: "Load more" });
  assert.equal((more as HTMLButtonElement).disabled, false, "paging works again");
  await act(async () => answerOld(page([delivery(2, "failed")])));
  assert.ok(screen.queryByTestId("feishu-bridge-delivery-00000002-0000-4000-8000-00000000d000") === null, "the old page is dropped");
  assert.equal((screen.getByRole("button", { name: "Load more" }) as HTMLButtonElement).disabled, false, "and leaves paging alone");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await waitFor(() => deliveryRow(3));
  assert.equal(client.listDeliveries.mock.calls.at(-1)?.[0], "c2", "from the new first page's cursor");
});

test("deliveries: a decision that answers after the connection changed never acts on the new one", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockResolvedValue(page([delivery(1, "failed")]));
  let answerDecision!: (cause: unknown) => void;
  client.decideDelivery.mockImplementation(() => new Promise((_, reject) => { answerDecision = reject; }));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  fireEvent.click(within(await waitFor(() => deliveryRow(1))).getByRole("button", { name: "Send again" }));
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Send again" }));
  await waitFor(() => assert.equal(client.decideDelivery.mock.calls.length, 1));
  // A stale credential edit makes the card read again: it is connection B now (a new connection epoch).
  client.replaceCredentials.mockRejectedValue(refusal(409, "feishu_state_changed"));
  client.load.mockResolvedValue(answer("manager", { ...VERIFIED, connectionEpoch: 2 }));
  fireEvent.click(screen.getByRole("button", { name: "Replace credentials" }));
  type("feishu-bridge-replace-app-secret", "secret-value-9");
  fireEvent.click(within(screen.getByTestId("feishu-bridge-replace")).getByRole("button", { name: "Replace credentials" }));
  await waitFor(() => assert.ok(client.listDeliveries.mock.calls.length >= 2, "B's list read"));
  const reads = client.load.mock.calls.length;
  // A's decision then answers 403: it belonged to A, so B keeps its manager controls and no extra read starts.
  await act(async () => answerDecision(refusal(403, "feishu_bridge_not_authorized")));
  assert.ok(screen.queryByTestId("feishu-bridge-demoted") === null, "not demoted");
  assert.ok(screen.getByTestId("feishu-bridge-connection-actions"));
  assert.equal(client.load.mock.calls.length, reads);
});

test("deliveries: a list that can't be read says so with Try again", async () => {
  const client = fakeClient(answer("manager", VERIFIED));
  client.listDeliveries.mockRejectedValueOnce(refusal(503, "feishu_bridge_unavailable"));
  client.listDeliveries.mockResolvedValue(page([delivery(1, "failed")]));
  renderWithIntl(<FeishuBridgeCard canManage client={client} channels={CHANNELS} />);
  const failed = await screen.findByTestId("feishu-bridge-deliveries-read-failed");
  assert.ok(within(failed).getByText("Couldn't read the Feishu deliveries."));
  fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
  await waitFor(() => deliveryRow(1));
  await waitFor(() => assert.ok(screen.queryByTestId("feishu-bridge-deliveries-read-failed") === null, "the failure notice goes"));
});

test("the connection's problems are one Status block after the steps", async () => {
  const unsent = [{ deliveryId: "11111111-1111-4111-8111-111111111111", raftChannelId: "22222222-2222-4222-8222-222222222222", files: 2, since: "2026-12-02T03:05:00.000Z" }];
  const client = fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }), ["im:resource", "im:chat:readonly"], unsent);
  renderWithIntl(<FeishuBridgeCard canManage client={client} />);
  const status = await screen.findByTestId("feishu-bridge-status");
  assert.ok(within(status).getByText("Status"));
  // The missing permissions are one row: how many, what each one's absence does, then the fix once (Kirby).
  const scopes = await within(status).findByTestId("feishu-bridge-missing-scopes");
  assert.match(scopes.textContent ?? "", /Feishu app is missing 2 permissions/u);
  assert.match(within(scopes).getByTestId("feishu-bridge-missing-scope-im:resource").textContent ?? "", /^im:resource: Images and files from Raft show in Feishu as a link to Raft\.$/u);
  assert.match(within(scopes).getByTestId("feishu-bridge-missing-scope-im:chat:readonly").textContent ?? "", /^im:chat:readonly: Feishu members show without their real names/u);
  assert.equal((scopes.textContent ?? "").match(/developer console/gu)?.length, 1);
  assert.match(within(status).getByTestId("feishu-bridge-unsent-files").textContent ?? "", /2 files from the last 7 days/u);
  // It comes before the connection's details.
  const connection = screen.getByTestId("feishu-bridge-connection");
  assert.ok(status.compareDocumentPosition(connection) & Node.DOCUMENT_POSITION_FOLLOWING);
  cleanup();

  // A secret Feishu refuses: its row's Replace credentials opens the form; a missing permission waits until then.
  const refused = fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z", installState: "reauth_required" }), ["im:resource"]);
  renderWithIntl(<FeishuBridgeCard canManage client={refused} />);
  const reauth = await screen.findByTestId("feishu-bridge-reauth");
  assert.ok(screen.getByTestId("feishu-bridge-status").contains(reauth));
  assert.ok(screen.queryByTestId("feishu-bridge-missing-scope-im:resource") === null);
  fireEvent.click(within(reauth).getByRole("button", { name: "Replace credentials" }));
  assert.ok(screen.getByTestId("feishu-bridge-replace"));
  // Opening the form changes nothing yet: the refused secret is still the problem, and a permission still waits.
  assert.ok(screen.getByTestId("feishu-bridge-reauth"));
  assert.ok(screen.queryByTestId("feishu-bridge-missing-scopes") === null);
  assert.ok(within(screen.getByTestId("feishu-bridge-reauth")).queryByRole("button", { name: "Replace credentials" }) === null);
  cleanup();

  // A member reads the refused secret too, with who can fix it and no button.
  renderWithIntl(<FeishuBridgeCard canManage={false} client={fakeClient(answer("member", { installState: "reauth_required" }))} />);
  const memberReauth = await screen.findByTestId("feishu-bridge-reauth");
  assert.match(memberReauth.textContent ?? "", /Messages aren't syncing · An owner or admin can fix it/u);
  assert.ok(within(memberReauth).queryByRole("button") === null);
  cleanup();

  // The details can't be read but the overview knows a permission is missing: it stays said, with Try again.
  const unreadable = fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }), ["im:resource"]);
  unreadable.outboundNotes.mockRejectedValueOnce(new Error("offline"));
  renderWithIntl(<FeishuBridgeCard canManage client={unreadable} healthReason="permission_missing" />);
  const unread = await screen.findByTestId("feishu-bridge-missing-scopes-unread");
  assert.match(unread.textContent ?? "", /Couldn't load which permissions are missing/u);
  fireEvent.click(within(unread).getByRole("button", { name: "Try again" }));
  assert.ok(await screen.findByTestId("feishu-bridge-missing-scopes"));
  assert.ok(screen.queryByTestId("feishu-bridge-missing-scopes-unread") === null);
  cleanup();

  // Nothing wrong: no block.
  renderWithIntl(<FeishuBridgeCard canManage client={fakeClient(answer("manager", { callbackVerifiedAt: "2026-12-02T03:05:00.000Z" }))} />);
  await screen.findByTestId("feishu-bridge-connection");
  assert.ok(screen.queryByTestId("feishu-bridge-status") === null);
});
