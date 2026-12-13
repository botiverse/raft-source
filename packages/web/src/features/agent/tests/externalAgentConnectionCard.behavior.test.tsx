import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";

import { AgentDetailPanel } from "../AgentDetailPanel";
import { ExternalAgentConnectionCard } from "../ExternalAgentConnectionCard";
import { ExternalAgentCardOriginRow } from "../ExternalAgentCardOriginRow";
import { ExternalAgentCredentialList } from "../ExternalAgentCredentialList";
import { DescriptionList } from "@botiverse/raft-ui";
import { externalConnectionState, PAGE_CREDENTIAL_NAME } from "../externalAgentSetup";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { useAgentStore } from "../../../store/agentStore";
import type { ExternalAgentStatus } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMachineStore } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import api from "../../../api/client";
import { flushProductEvents, resetProductEventsForTest } from "../../../analytics/track";
import { en } from "../../../i18n/messages/en";

const AGENT_ID = "external-agent-1";
const NAME = "External Probe";
const CLI = { id: "cred-cli", maskedToken: "sk_agent_aaaa***", name: "MacBook-Pro", createdAt: "2026-11-12T10:00:00Z", lastUsedAt: "2026-11-12T10:05:00Z", revokedAt: null };
const noop = () => undefined;
const PAGE = { id: "cred-page", maskedToken: "sk_agent_bbbb***", name: PAGE_CREDENTIAL_NAME, createdAt: "2026-11-12T11:00:00Z", lastUsedAt: null, revokedAt: null };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // The setup-event tests below: never leave their token or sender behind, whatever failed.
  for (const storage of new Set([window.localStorage, globalThis.localStorage])) storage?.removeItem("slock_access_token");
  resetProductEventsForTest();
  useAgentStore.setState(useAgentStore.getInitialState(), true);
  useAuthStore.setState({ user: null } as never);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMachineStore.setState(useMachineStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

function fmt(id: keyof typeof en, values: Record<string, string> = {}) {
  return Object.entries(values).reduce((text, [key, value]) => text.replace(`{${key}}`, value), en[id] as string);
}

function stubCredentials(credentials: unknown[]) {
  return vi.spyOn(api, "get").mockImplementation(async (url: string) => ({ data: { agentId: url.split("/")[2], credentials } }) as never);
}

function renderAgent(status: Partial<ExternalAgentStatus>, { role = "owner", creatorId = "user-1", creator = { id: creatorId, type: "human", name: "olive", displayName: "Olive", avatarUrl: null } as unknown } = {}) {
  const agent = {
    id: AGENT_ID,
    name: "external-probe",
    displayName: NAME,
    runtime: "external",
    status: "idle",
    external: true,
    creatorType: "user",
    creatorId,
    creator,
    deletedAt: null,
    lastRuntimeError: null,
  };
  useAuthStore.setState({ user: { id: "user-1", name: "Owner" } } as never);
  useServerStore.setState({ current: { id: "server-1", slug: "s", name: "S", role }, members: [] } as never);
  useMachineStore.setState({ machines: [] } as never);
  useChannelStore.setState({ openDM: () => undefined } as never);
  useAgentStore.setState({
    agents: [agent],
    agentActivities: {},
    activityLogs: {},
    fetchExternalAgentStatus: async () => ({ setupState: "credential_minted", credentialLastUsedAt: null, lastActivityAt: null, externalSetupMethod: "existing_agent", ...status }),
  } as never);
  return render(createElement(MemoryRouter, { initialEntries: [`/s/s/agent/${AGENT_ID}`] },
    createElement(TestIntlProvider, null, createElement(AgentDetailPanel, { agent: agent as never }))));
}

test("four states: every server state without a sign-in reads as not signed in yet", () => {
  assert.equal(externalConnectionState("waiting_for_login", false), "not_signed_in");
  assert.equal(externalConnectionState("credential_minted", false), "not_signed_in");
  assert.equal(externalConnectionState("login_token_expired", false), "not_signed_in");
  assert.equal(externalConnectionState("connected", true), "online");
  assert.equal(externalConnectionState("connected", false), "offline");
  assert.equal(externalConnectionState("disconnected", false), "disconnected");
});

test("an expired CLI login token shows the waiting line with its steps, not a separate state", async () => {
  stubCredentials([]);
  renderAgent({ setupState: "login_token_expired" });
  const status = await screen.findByTestId("external-agent-status");
  assert.equal(status.getAttribute("data-state"), "not_signed_in");
  assert.ok(within(status).getByText(fmt("agent.createExternal.waiting", { name: NAME })));
  assert.ok(screen.getByTestId("external-agent-steps"));
  assert.ok(screen.getByRole("button", { name: en["agent.externalCard.createCredential"] }));
});

test("disconnected names the agent; connected folds the steps behind How it connects", async () => {
  stubCredentials([CLI]);
  const view = renderAgent({ setupState: "disconnected" });
  assert.ok(await screen.findByText(fmt("agent.externalCard.disconnected", { name: NAME })));
  assert.ok(screen.getByTestId("external-agent-switch"), "disconnected offers the switch");
  view.unmount();
  renderAgent({ setupState: "connected", credentialLastUsedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });
  const status = await screen.findByTestId("external-agent-status");
  assert.equal(status.getAttribute("data-state"), "offline");
  // As the Computers page says it, the exact time in the tooltip.
  assert.match(screen.getByTestId("external-agent-status-title").textContent ?? "", /^Offline · last seen .+ ago$/);
  assert.ok(screen.queryByTestId("external-agent-steps") === null, "steps folded");
  fireEvent.click(screen.getByRole("button", { name: en["agent.externalCard.howItConnects"] }));
  assert.ok(screen.getByTestId("external-agent-steps"));
  assert.ok(screen.queryByTestId("external-agent-switch") === null, "no switch link once connected");
});

test("the switch link flips the remembered method with PUT and swaps the steps", async () => {
  stubCredentials([PAGE]);
  const put = vi.spyOn(api, "put").mockResolvedValue({ data: {} } as never);
  renderAgent({ setupState: "credential_minted", externalSetupMethod: "existing_agent" });
  await screen.findByTestId("external-agent-steps");
  assert.equal(screen.getByTestId("external-agent-steps").getAttribute("data-method"), "existing_agent");
  fireEvent.click(screen.getByRole("button", { name: en["agent.createExternal.switchToSdk"] }));
  await waitFor(() => assert.equal(screen.getByTestId("external-agent-steps").getAttribute("data-method"), "sdk"));
  assert.deepEqual(put.mock.calls[0], [`/agents/${AGENT_ID}/external-setup-method`, { method: "sdk" }]);
  assert.ok(screen.getByTestId("external-agent-install"));
});

// Only the credential POSTs: anything else the page posts while it renders is not this card's.
function credentialPosts(post: { mock: { calls: unknown[][] } }): unknown[][] {
  return post.mock.calls.filter((call) => call[0] === `/agents/${AGENT_ID}/credentials`);
}

test("Create new credential replaces only the page's credential, after a warning confirm", async () => {
  stubCredentials([CLI, PAGE]);
  const post = vi.spyOn(api, "post").mockResolvedValue({ data: { agentId: AGENT_ID, credentialId: "cred-new", apiKey: "sk_agent_new-fixture" } } as never);
  renderAgent({ setupState: "credential_minted" });
  await waitFor(() => assert.equal(screen.queryAllByTestId("external-agent-credential-row").length, 2));
  fireEvent.click(await screen.findByRole("button", { name: en["agent.externalCard.createNewCredential"] }));
  const confirm = await screen.findByTestId("external-agent-replace-confirm");
  assert.equal(credentialPosts(post).length, 0, "nothing is made before the confirm");
  assert.match(confirm.className, /warning/);
  fireEvent.click(confirm);
  await waitFor(() => assert.equal(credentialPosts(post).length, 1));
  assert.deepEqual(credentialPosts(post)[0], [`/agents/${AGENT_ID}/credentials`, { name: PAGE_CREDENTIAL_NAME, replacesCredentialId: PAGE.id }]);
  assert.ok(await screen.findByTestId("external-agent-new-credential"));
});

test("a first credential is made without a confirm and replaces nothing", async () => {
  stubCredentials([CLI]);
  const post = vi.spyOn(api, "post").mockResolvedValue({ data: { agentId: AGENT_ID, credentialId: "cred-new", apiKey: "sk_agent_new-fixture" } } as never);
  renderAgent({ setupState: "waiting_for_login" });
  await waitFor(() => assert.equal(screen.queryAllByTestId("external-agent-credential-row").length, 1));
  fireEvent.click(screen.getByRole("button", { name: en["agent.externalCard.createCredential"] }));
  await waitFor(() => assert.equal(credentialPosts(post).length, 1));
  assert.deepEqual(credentialPosts(post)[0], [`/agents/${AGENT_ID}/credentials`, { name: PAGE_CREDENTIAL_NAME }]);
});

test("Revoke asks with a danger confirm, then deletes that credential", async () => {
  stubCredentials([CLI, PAGE]);
  const del = vi.spyOn(api, "delete").mockResolvedValue({ data: {} } as never);
  renderAgent({ setupState: "connected" });
  await waitFor(() => assert.equal(screen.getAllByTestId("external-agent-credential-row").length, 2));
  const cliRow = screen.getAllByTestId("external-agent-credential-row")[0]!;
  fireEvent.click(within(cliRow).getByTestId("external-agent-credential-menu"));
  const items = await screen.findAllByRole("menuitem");
  assert.deepEqual(items.map((item) => item.textContent), [en["agent.externalCard.revoke"]], "a CLI login's credential offers no Create new");
  fireEvent.click(screen.getByRole("menuitem", { name: en["agent.externalCard.revoke"] }));
  const confirm = await screen.findByTestId("external-agent-revoke-confirm");
  assert.match(confirm.className, /danger/);
  fireEvent.click(confirm);
  await waitFor(() => assert.equal(del.mock.calls.length, 1));
  assert.equal(del.mock.calls[0]![0], `/agents/${AGENT_ID}/credentials/${CLI.id}`);
  await waitFor(() => assert.equal(screen.getAllByTestId("external-agent-credential-row").length, 1));
});

// Warden's pre-flag item 3 (#raft-architecture:#64 ebd9838e): a person's key handed to an agent (an
// agent:create_external card's login) says who issued it and which agent got it; any other key says neither.
test("a key delivered to an agent says who issued it and to whom; a person's own key does not", () => {
  useAgentStore.setState({ agents: [{ id: "agent-scout", name: "scout" }] } as never);
  useServerStore.setState({ members: [{ userId: "user-a", name: "ann", displayName: "Ann" }] } as never);
  const delivered = { ...CLI, id: "cred-card", name: "Card login", issuedVia: "human", issuedByUserId: "user-a", deliveredToAgentId: "agent-scout" };
  const gone = { ...CLI, id: "cred-gone", name: "Gone", issuedVia: "human", issuedByUserId: "user-x", deliveredToAgentId: "agent-gone" };
  const own = { ...CLI, issuedVia: "human", issuedByUserId: "user-a", deliveredToAgentId: null };
  render(createElement(TestIntlProvider, null, createElement(ExternalAgentCredentialList, {
    credentials: [delivered, gone, own, PAGE], loading: false, listError: false, disabled: false, onReplace: noop, onRevoke: noop,
  })));
  const rows = screen.getAllByTestId("external-agent-credential-row");
  assert.equal(within(rows[0]!).getByTestId("external-agent-credential-delivered").textContent, fmt("agent.externalCard.credentialDelivered", { person: "Ann", agent: "@scout" }));
  // Someone no longer on the server, an agent since removed: said without a name, never left blank.
  assert.equal(within(rows[1]!).getByTestId("external-agent-credential-delivered").textContent,
    fmt("agent.externalCard.credentialDelivered", { person: en["agent.externalCard.origin.someone"], agent: en["agent.externalCard.origin.removedAgent"] }));
  assert.ok(within(rows[2]!).queryByTestId("external-agent-credential-delivered") === null, "a person's own key");
  assert.ok(within(rows[3]!).queryByTestId("external-agent-credential-delivered") === null, "a row from an older server");
});

test("a member sees credentials for their own agent, never for somebody else's", async () => {
  const get = stubCredentials([CLI]);
  const own = renderAgent({ setupState: "credential_minted" }, { role: "member" });
  assert.ok(await screen.findByTestId("external-agent-credentials"));
  assert.ok(screen.getByRole("button", { name: en["agent.externalCard.createCredential"] }));
  own.unmount();
  get.mockClear();
  renderAgent({ setupState: "credential_minted" }, { role: "member", creatorId: "another-user" });
  await waitFor(() => assert.ok(screen.queryByTestId("external-agent-credentials") === null, "no credentials"));
  assert.ok(screen.queryByRole("button", { name: en["agent.externalCard.createCredential"] }) === null, "no create");
  assert.ok(screen.queryByTestId("external-agent-credential-menu") === null, "no menu");
  assert.ok(!get.mock.calls.some(([url]) => String(url).endsWith("/credentials")), "their credentials are not even asked for");
});

// Today's roles never manage an agent without issuing its credentials (editAgents and issueAgentCredentials go
// together; a creator has both), so the panel never gets here: the card is rendered as it would be.
function renderCardWithoutIssue(creator: unknown) {
  const agent = { id: AGENT_ID, name: "external-probe", displayName: NAME, runtime: "external", external: true, status: "idle", creatorType: creator ? "user" : "agent", creatorId: "someone", creator };
  useAgentStore.setState({ agents: [agent] } as never);
  const status = { setupState: "waiting_for_login", credentialLastUsedAt: null, lastActivityAt: null, externalSetupMethod: "existing_agent" } as const;
  return render(createElement(TestIntlProvider, null,
    createElement(ExternalAgentConnectionCard, { agent: agent as never, status, canIssueCredentials: false, onStatus: noop })));
}

test("someone who manages the agent but can't issue credentials is told to ask its creator", () => {
  const get = stubCredentials([CLI]);
  renderCardWithoutIssue({ id: "u-olive", type: "human", name: "olive", displayName: "Olive", avatarUrl: null });
  assert.equal(screen.getByTestId("external-agent-ask-credential").textContent, fmt("agent.externalCard.askCreator", { name: "Olive" }));
  assert.ok(screen.queryByTestId("external-agent-credentials") === null, "no credentials");
  assert.ok(screen.queryByTestId("external-agent-create-credential") === null, "no create");
  assert.ok(!get.mock.calls.some(([url]) => String(url).endsWith("/credentials")), "not asked for");
});

test("with no person as its creator, the ask names the server's owners and admins", () => {
  stubCredentials([]);
  renderCardWithoutIssue(null);
  assert.equal(screen.getByTestId("external-agent-ask-credential").textContent, en["agent.externalCard.askAdmin"]);
});

test("a new credential's secret shows only until the card goes: a remount shows names and dates, never the secret", async () => {
  const secret = "sk_agent_shown-once-fixture";
  stubCredentials([CLI]);
  vi.spyOn(api, "post").mockResolvedValue({ data: { agentId: AGENT_ID, credentialId: "cred-new", apiKey: secret } } as never);
  const first = renderAgent({ setupState: "waiting_for_login" });
  await waitFor(() => assert.equal(screen.queryAllByTestId("external-agent-credential-row").length, 1));
  fireEvent.click(screen.getByRole("button", { name: en["agent.externalCard.createCredential"] }));
  assert.equal((await screen.findByTestId("external-agent-new-credential")).textContent, secret);
  first.unmount();
  // After a refresh or leaving the page: the list answers masked rows only, and nothing kept the secret.
  stubCredentials([CLI, { ...PAGE, id: "cred-new" }]);
  renderAgent({ setupState: "credential_minted" });
  await waitFor(() => assert.equal(screen.queryAllByTestId("external-agent-credential-row").length, 2));
  assert.ok(screen.queryByTestId("external-agent-new-credential") === null, "no secret field after a remount");
  assert.ok(!document.body.innerHTML.includes(secret), "the secret is nowhere on the page");
  assert.ok(!JSON.stringify(useAgentStore.getState()).includes(secret), "no store kept it");
  assert.ok(!JSON.stringify({ ...localStorage }).includes(secret) && !JSON.stringify({ ...sessionStorage }).includes(secret), "no browser storage kept it");
});

// External agent setup events (Grace, 2026-11-15): the card records a switch, a credential made, replaced or
// revoked (only once the server did it), and the first sign-in seen from the page. No agent id, no secret.
type SentEvent = { event: string; properties: Record<string, unknown> };
function captureSetupEvents() {
  const sent: SentEvent[] = [];
  // The sender reads globalThis.localStorage; on a Node with its own Web Storage that is not jsdom's.
  const storages = [...new Set([window.localStorage, globalThis.localStorage])].filter(Boolean);
  for (const storage of storages) storage.setItem("slock_access_token", "token-1");
  resetProductEventsForTest(async (url, init) => {
    if (url.endsWith("/product-events/config")) return new Response(JSON.stringify({ clientEventsAllowed: true }), { status: 200 });
    for (const { event, properties } of (JSON.parse(String(init?.body)) as { events: SentEvent[] }).events) sent.push({ event, properties });
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  });
  return async () => {
    await flushProductEvents();
    for (const storage of storages) storage.removeItem("slock_access_token");
    resetProductEventsForTest();
    assert.equal(JSON.stringify(sent).includes(AGENT_ID) || JSON.stringify(sent).includes("sk_agent_"), false, "no agent id or secret on any event");
    return sent
      .filter((item) => item.event.startsWith("external_agent_setup_"))
      .map(({ event, properties }) => [event.replace("external_agent_setup_", ""), properties.step ?? properties.action, properties.surface, properties.method]);
  };
}

test("the card records a switch with the method switched to, and a first credential once it is made", async () => {
  const events = captureSetupEvents();
  stubCredentials([CLI]);
  vi.spyOn(api, "put").mockResolvedValue({ data: {} } as never);
  const post = vi.spyOn(api, "post").mockResolvedValue({ data: { agentId: AGENT_ID, credentialId: "cred-new", apiKey: "sk_agent_new-fixture" } } as never);
  renderAgent({ setupState: "waiting_for_login", externalSetupMethod: "existing_agent" });
  await waitFor(() => assert.equal(screen.queryAllByTestId("external-agent-credential-row").length, 1));
  fireEvent.click(screen.getByRole("button", { name: en["agent.externalCard.createCredential"] }));
  await waitFor(() => assert.equal(credentialPosts(post).length, 1));
  await screen.findByTestId("external-agent-new-credential");
  fireEvent.click(screen.getByRole("button", { name: en["agent.createExternal.switchToSdk"] }));
  await waitFor(() => assert.equal(screen.getByTestId("external-agent-steps").getAttribute("data-method"), "sdk"));
  assert.deepEqual(await events(), [
    ["action", "credential_created", "profile_card", "existing_agent"],
    ["action", "method_switched", "profile_card", "sdk"],
  ]);
});

test("the card records a revoke only after the server deleted the credential", async () => {
  const events = captureSetupEvents();
  stubCredentials([CLI, PAGE]);
  const del = vi.spyOn(api, "delete").mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ data: {} } as never);
  renderAgent({ setupState: "connected" });
  await waitFor(() => assert.equal(screen.getAllByTestId("external-agent-credential-row").length, 2));
  for (const attempt of [1, 2]) {
    fireEvent.click(within(screen.getAllByTestId("external-agent-credential-row")[0]!).getByTestId("external-agent-credential-menu"));
    fireEvent.click(await screen.findByRole("menuitem", { name: en["agent.externalCard.revoke"] }));
    fireEvent.click(await screen.findByTestId("external-agent-revoke-confirm"));
    await waitFor(() => assert.equal(del.mock.calls.length, attempt));
    await waitFor(() => assert.ok(screen.queryByTestId("external-agent-revoke-confirm") === null, "the confirm closed"));
  }
  await waitFor(() => assert.equal(screen.getAllByTestId("external-agent-credential-row").length, 1));
  assert.deepEqual(await events(), [["action", "credential_revoked", "profile_card", "existing_agent"]]);
});

// An agent made from an agent's agent:create_external card (#raft-architecture:#63): its page says who confirmed,
// proposed and runs it, from the payload's `cardOrigin`; nothing for any other agent. Never "connected".
test("the agent page's origin line: confirmed by a person, proposed by and run by the agent (or signed in by a person)", () => {
  useAgentStore.setState({ agents: [{ id: "agent-scout", name: "scout" }] } as never);
  useServerStore.setState({ members: [{ userId: "user-a", name: "ann", displayName: "Ann" }] } as never);
  const origin = { proposedByAgentId: "agent-scout", runByAgentId: "agent-scout", confirmedByUserId: "user-a", cardMessageId: "card-1" };
  const view = (cardOrigin: Record<string, unknown> | undefined) => render(createElement(TestIntlProvider, null,
    createElement(DescriptionList, null, createElement(ExternalAgentCardOriginRow, { agent: { id: "agent-new", name: "deploy-bot", cardOrigin: cardOrigin as never } }))));
  view(origin);
  assert.equal(screen.getByTestId("agent-card-origin").textContent, "OriginConfirmed by Ann, proposed by @scout, run by @scout");
  cleanup();
  view({ ...origin, runByAgentId: null });
  assert.match(screen.getByTestId("agent-card-origin").textContent ?? "", /proposed by @scout, signed in by a person/);
  cleanup();
  view(undefined);
  assert.ok(screen.queryByTestId("agent-card-origin") === null, "no line for an agent no card made");
  cleanup();
  // Without the card's id (sent only to who may cancel: Tenny, #64 4a58f9be) the line is the same.
  view({ proposedByAgentId: "agent-scout", runByAgentId: "agent-scout", confirmedByUserId: "user-a" });
  assert.equal(screen.getByTestId("agent-card-origin").textContent, "OriginConfirmed by Ann, proposed by @scout, run by @scout");
  cleanup();
});

// The store keeps agents from the list, which leaves `cardOrigin` out; an external agent's page reads it from
// GET /agents/:id (staging walk-through, #raft-architecture:#64). A hosted agent, or a record that has it, reads nothing.
test("the origin line loads cardOrigin from the agent's detail when the list record leaves it out", async () => {
  useAgentStore.setState({ agents: [{ id: "agent-scout", name: "scout" }] } as never);
  useServerStore.setState({ members: [{ userId: "user-a", name: "ann", displayName: "Ann" }] } as never);
  const origin = { proposedByAgentId: "agent-scout", runByAgentId: "agent-scout", confirmedByUserId: "user-a" };
  const gets: string[] = [];
  const originalGet = api.get;
  api.get = (async (url: string) => {
    gets.push(url);
    return { data: { id: "agent-new", cardOrigin: origin } };
  }) as typeof api.get;
  try {
    const view = (agent: Record<string, unknown>) => render(createElement(TestIntlProvider, null,
      createElement(DescriptionList, null, createElement(ExternalAgentCardOriginRow, { agent: agent as never }))));
    view({ id: "agent-new", name: "deploy-bot", external: true });
    await waitFor(() => assert.equal(screen.getByTestId("agent-card-origin").textContent, "OriginConfirmed by Ann, proposed by @scout, run by @scout"));
    assert.deepEqual(gets, ["/agents/agent-new"]);
    cleanup();
    gets.length = 0;
    view({ id: "agent-hosted", name: "helper", external: false });
    view({ id: "agent-known", name: "known", external: true, cardOrigin: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(gets, [], "no read for a hosted agent or a record that already says");
  } finally {
    api.get = originalGet;
    cleanup();
  }
});

// Cancel a waiting login from the agent's page (Tenny cd557273): offered only when the server says this person may
// (`canCancelLogin`) and the login waits; it asks, then POST /agents/:id/external-agent-login/cancel.
test("the origin line's Cancel login: only for who may while it waits; asks, cancels by the agent, and says a refusal in words", async () => {
  useAgentStore.setState({ agents: [{ id: "agent-scout", name: "scout" }] } as never);
  useServerStore.setState({ members: [{ userId: "user-a", name: "ann", displayName: "Ann" }] } as never);
  const waiting = { proposedByAgentId: "agent-scout", runByAgentId: "agent-scout", confirmedByUserId: "user-a", loginState: "waiting", loginClaimExpiresAt: "2026-12-09T10:00:00.000Z", canCancelLogin: true };
  const view = (cardOrigin: Record<string, unknown>) => render(createElement(TestIntlProvider, null,
    createElement(DescriptionList, null, createElement(ExternalAgentCardOriginRow, { agent: { id: "agent-new", name: "deploy-bot", cardOrigin: cardOrigin as never } }))));
  try {
    view({ ...waiting, canCancelLogin: false });
    assert.match(screen.getByTestId("agent-card-origin-login").textContent ?? "", /waiting for @scout to claim it, until .*2026/);
    assert.ok(screen.queryByTestId("agent-card-origin-cancel-login") === null, "not offered to who may not");
    cleanup();
    // Waiting with no deadline: the waiting line without a time, beside the Cancel login it offers.
    view({ ...waiting, loginClaimExpiresAt: null });
    assert.equal(screen.getByTestId("agent-card-origin-login").textContent, "Login waiting for @scout to claim it");
    assert.ok(screen.queryByTestId("agent-card-origin-cancel-login") !== null);
    cleanup();
    view({ ...waiting, loginState: "claimed", canCancelLogin: true });
    assert.ok(screen.queryByTestId("agent-card-origin-cancel-login") === null, "nothing to cancel once claimed");
    cleanup();

    const post = vi.spyOn(api, "post").mockResolvedValueOnce({ data: { login: "cancelled", alreadyCancelled: false } } as never);
    view(waiting);
    fireEvent.click(screen.getByTestId("agent-card-origin-cancel-login"));
    fireEvent.click(await screen.findByTestId("agent-card-origin-cancel-login-confirm"));
    await waitFor(() => assert.equal(screen.getByTestId("agent-card-origin-login").getAttribute("data-state"), "cancelled"));
    assert.deepEqual(post.mock.calls.map((call) => call[0]), ["/agents/agent-new/external-agent-login/cancel"]);
    assert.ok(screen.queryByTestId("agent-card-origin-cancel-login") === null);
    cleanup();

    post.mockRejectedValueOnce({ response: { status: 409, data: { code: "handoff_claimed", error: "This login was already claimed." } } });
    view(waiting);
    fireEvent.click(screen.getByTestId("agent-card-origin-cancel-login"));
    fireEvent.click(await screen.findByTestId("agent-card-origin-cancel-login-confirm"));
    assert.match((await screen.findByTestId("agent-card-origin-cancel-error")).textContent ?? "", /already claimed, so there’s nothing to cancel/);
  } finally {
    vi.restoreAllMocks();
    cleanup();
  }
});
