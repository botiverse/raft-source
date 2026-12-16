import "../../../../tests/helpers/domSetup";

// The external agent's two-step create dialog (#wg-external-agent-ux:#2): Next makes the agent, records how it
// will run and makes its one agent credential; step 2 shows how to connect it and waits for the first sign-in;
// switching ways keeps the same credential; Cancel before it connects discards the agent; Done goes to its page.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import api from "../../../api/client";
import { useAgentStore } from "../../../store/agentStore";
import { useServerStore } from "../../../store/serverStore";
import { useChannelStore } from "../../../store/channelStore";
import { useChannelAuthorityStore } from "../../../store/channelAuthorityStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { CreateExternalAgentDialog } from "../CreateExternalAgentDialog";
import { CreateExternalAgentFromCardDialog } from "../CreateExternalAgentFromCardDialog";
import { PAGE_CREDENTIAL_NAME } from "../externalAgentSetup";

const original = { get: api.get, post: api.post, put: api.put, delete: api.delete };
const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const KEY = "sk_agent_test0000000000000000000000";

type Call = { method: string; url: string; body?: unknown };

function mockApi(state: { connected: boolean }) {
  const calls: Call[] = [];
  api.post = (async (url: string, body?: unknown) => {
    calls.push({ method: "post", url, body });
    if (url === "/agents") return { data: { id: AGENT_ID, name: "Nathan", displayName: "Nathan", status: "inactive", runtime: "external" } } as never;
    if (url === `/agents/${AGENT_ID}/credentials`) return { data: { agentId: AGENT_ID, credentialId: "cred-1", apiKey: KEY } } as never;
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;
  api.put = (async (url: string, body?: unknown) => {
    calls.push({ method: "put", url, body });
    return { data: body } as never;
  }) as typeof api.put;
  api.get = (async (url: string) => {
    calls.push({ method: "get", url });
    if (url === `/agents/${AGENT_ID}/external-status`) {
      return { data: { setupState: state.connected ? "connected" : "credential_minted", credentialLastUsedAt: null, lastActivityAt: null } } as never;
    }
    return { data: {} } as never;
  }) as typeof api.get;
  api.delete = (async (url: string) => {
    calls.push({ method: "delete", url });
    return { data: {} } as never;
  }) as typeof api.delete;
  return calls;
}

function Where() {
  const location = useLocation();
  return <span data-testid="where">{location.pathname}</span>;
}

function renderDialog(onClose: () => void) {
  useServerStore.setState({ current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "owner", plan: "pro" } } as never);
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/server/members"]}>
        <CreateExternalAgentDialog onClose={onClose} />
        <Where />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function next(name: string) {
  fireEvent.change(screen.getByTestId("create-external-agent-name"), { target: { value: name } });
  await act(async () => { fireEvent.click(screen.getByTestId("create-external-agent-next")); });
  await screen.findByTestId("create-external-agent-setup");
}

afterEach(() => {
  cleanup();
  Object.assign(api, original);
  useAgentStore.setState(useAgentStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

test("Next makes the agent, records an existing agent, makes the one credential; step 2 gives the prompt and the credential", async () => {
  const calls = mockApi({ connected: false });
  renderDialog(() => undefined);
  await next("Nathan");
  const created = calls.find((call) => call.method === "post" && call.url === "/agents");
  assert.equal((created?.body as { external?: boolean }).external, true);
  assert.deepEqual(calls.find((call) => call.method === "put")?.body, { method: "existing_agent" });
  assert.deepEqual(calls.find((call) => call.url === `/agents/${AGENT_ID}/credentials`)?.body, { name: PAGE_CREDENTIAL_NAME });
  assert.match(screen.getByTestId("create-external-agent-prompt").textContent ?? "", /raft agent login --server .* --agent 11111111-1111-4111-8111-111111111111 --profile-slug Nathan/);
  // After signing in (Sage, #wg-ax:2438df62): use the profile, and check the inbox, since Raft won't start it.
  assert.match(screen.getByTestId("create-external-agent-prompt").textContent ?? "", /raft --profile Nathan inbox check/);
  assert.equal(screen.getByTestId("create-external-agent-credential").textContent, KEY);
  assert.match(screen.getByTestId("create-external-agent-status").textContent ?? "", /Waiting for Nathan to connect/);
});

test("Show full prompt opens the prompt in place and says so to assistive technology", async () => {
  mockApi({ connected: false });
  renderDialog(() => undefined);
  await next("Nathan");
  const toggle = screen.getByTestId("create-external-agent-prompt-toggle");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.getAttribute("aria-controls"), screen.getByTestId("create-external-agent-prompt").id);
  await act(async () => { fireEvent.click(toggle); });
  assert.equal(screen.getByTestId("create-external-agent-prompt-toggle").getAttribute("aria-expanded"), "true");
});

test("switching to the SDK keeps the same credential, records the way, and makes nothing new", async () => {
  const calls = mockApi({ connected: false });
  renderDialog(() => undefined);
  await next("Nathan");
  const mintsBefore = calls.filter((call) => call.url === `/agents/${AGENT_ID}/credentials`).length;
  await act(async () => { fireEvent.click(screen.getByTestId("create-external-agent-switch")); });
  assert.ok(screen.getByTestId("create-external-agent-sdk-steps"));
  assert.equal(screen.getByTestId("create-external-agent-credential").textContent, KEY);
  assert.match(screen.getByTestId("create-external-agent-code").textContent ?? "", /createRaftClient[\s\S]*RAFT_AGENT_CREDENTIAL[\s\S]*raft\.agent\.context\(\)/);
  assert.deepEqual(calls.filter((call) => call.method === "put").at(-1)?.body, { method: "sdk" });
  assert.equal(calls.filter((call) => call.url === `/agents/${AGENT_ID}/credentials`).length, mintsBefore, "no new credential");
  assert.equal(calls.filter((call) => call.method === "delete").length, 0, "nothing revoked");
});

test("once it signs in: online, the steps go, only Done, which opens its page", async () => {
  const state = { connected: false };
  mockApi(state);
  let closed = false;
  renderDialog(() => { closed = true; });
  await next("Nathan");
  state.connected = true;
  await waitFor(() => assert.ok(screen.getByTestId("create-external-agent-status").hasAttribute("data-connected")), { timeout: 5000 });
  assert.match(screen.getByTestId("create-external-agent-status").textContent ?? "", /Nathan is online/);
  assert.ok(screen.queryByTestId("create-external-agent-existing-steps") === null);
  assert.ok(screen.queryByTestId("create-external-agent-cancel") === null);
  await act(async () => { fireEvent.click(screen.getByTestId("create-external-agent-done")); });
  assert.equal(closed, true);
  assert.equal(screen.getByTestId("where").textContent, `/s/server/agent/${AGENT_ID}`);
});

test("Cancel before it connects asks, then discards the agent (and its credential with it)", async () => {
  const calls = mockApi({ connected: false });
  let closed = false;
  renderDialog(() => { closed = true; });
  await next("Nathan");
  await act(async () => { fireEvent.click(screen.getByTestId("create-external-agent-cancel")); });
  assert.ok(screen.getByTestId("create-external-agent-discard"));
  await act(async () => { fireEvent.click(screen.getByTestId("create-external-agent-discard-confirm")); });
  await waitFor(() => assert.equal(closed, true));
  assert.ok(calls.some((call) => call.method === "delete" && call.url.startsWith(`/agents/${AGENT_ID}`)), "the agent is deleted");
});

test("a failed credential leaves nothing: the agent made before it is discarded and step 1 stays", async () => {
  const calls = mockApi({ connected: false });
  const post = api.post;
  api.post = (async (url: string, body?: unknown) => {
    if (url === `/agents/${AGENT_ID}/credentials`) throw Object.assign(new Error("nope"), { response: { status: 500, data: { error: "Raft couldn't make a credential." } } });
    return post(url, body as never);
  }) as typeof api.post;
  renderDialog(() => undefined);
  fireEvent.change(screen.getByTestId("create-external-agent-name"), { target: { value: "Nathan" } });
  await act(async () => { fireEvent.click(screen.getByTestId("create-external-agent-next")); });
  await screen.findByTestId("create-external-agent-error");
  assert.ok(screen.queryByTestId("create-external-agent-setup") === null);
  assert.ok(calls.some((call) => call.method === "delete" && call.url.startsWith(`/agents/${AGENT_ID}`)), "the half-made agent is deleted");
});

test("while Next runs nothing closes the dialog: Cancel is disabled and Escape is ignored, then step 2 shows the credential", async () => {
  mockApi({ connected: false });
  const post = api.post;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  api.post = (async (url: string, body?: unknown) => {
    if (url === `/agents/${AGENT_ID}/credentials`) await held;
    return post(url, body as never);
  }) as typeof api.post;
  let closed = false;
  renderDialog(() => { closed = true; });
  fireEvent.change(screen.getByTestId("create-external-agent-name"), { target: { value: "Nathan" } });
  await act(async () => { fireEvent.click(screen.getByTestId("create-external-agent-next")); });
  const cancel = screen.getByTestId("create-external-agent-form-cancel") as HTMLButtonElement;
  assert.equal(cancel.disabled, true);
  fireEvent.click(cancel);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  assert.equal(closed, false);
  await act(async () => { release(); });
  await screen.findByTestId("create-external-agent-setup");
  assert.equal(closed, false);
  assert.equal(screen.getByTestId("create-external-agent-credential").textContent, KEY);
});

// Opened from an agent's agent:create_external card (#raft-architecture:#63): prefilled from the card, it says what
// the person confirms (ruling 1, and ruling 3 for a hosted proposer), leaves out a channel they can't add to and
// says why, may only tighten the card, confirms through the card's route and never says "connected".
const PROPOSER_ID = "22222222-2222-4222-8222-222222222222";
const CHANNEL_OK = "33333333-3333-4333-8333-333333333333";
const CHANNEL_NO = "44444444-4444-4444-8444-444444444444";
const CARD_ID = "55555555-5555-4555-8555-555555555555";

const CLAIM_BY = "2026-12-09T10:00:00.000Z";

async function renderFromCard(runBy: "proposer" | "human", opts: { proposer?: "hosted" | "external" | "unknown"; refuse?: unknown; servedWithoutVersion?: boolean } = {}) {
  const action = { type: "agent:create_external" as const, name: "deploy-bot", description: "Ships releases", runBy, channels: [CHANNEL_OK, CHANNEL_NO] };
  const metadata = { kind: "action-card", state: "prepared", ...(opts.servedWithoutVersion ? {} : { confirmationVersion: 2 }), requesterAgentId: PROPOSER_ID, action } as never;
  useServerStore.setState({ current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "owner", plan: "pro" } } as never);
  const proposer = opts.proposer ?? "hosted";
  useAgentStore.setState({ agents: proposer === "unknown" ? [] : [{ id: PROPOSER_ID, name: "scout", displayName: "Scout", runtime: proposer === "external" ? "external" : "claude", external: proposer === "external" }] } as never);
  const channels = [
    { id: CHANNEL_OK, name: "deploys", type: "channel", description: null, createdAt: "" },
    { id: CHANNEL_NO, name: "ops", type: "private", description: null, createdAt: "" },
  ];
  useChannelStore.setState({ channels, ensureChannel: async (id: string) => channels.find((c) => c.id === id) ?? null } as never);
  useChannelAuthorityStore.setState({ byChannel: {
    [CHANNEL_OK]: { authority: { role: "member", adminBasis: null, capabilities: { addChannelMembers: true }, revision: 1 }, observedSeq: 1 },
    [CHANNEL_NO]: { authority: { role: "member", adminBasis: null, capabilities: { addChannelMembers: false }, revision: 1 }, observedSeq: 1 },
  } });
  const confirmed: unknown[] = [];
  const calls: Call[] = [];
  api.post = (async (url: string, body?: unknown) => {
    calls.push({ method: "post", url, body });
    if (opts.refuse) throw opts.refuse;
    const sent = body as { name: string; runBy: "proposer" | "human"; channelIds: string[] };
    return { data: { messageId: CARD_ID, agentId: AGENT_ID, metadata: { ...(metadata as object), state: "executed", result: { kind: "external-agent", id: AGENT_ID, name: sent.name, runBy: sent.runBy, channelIds: sent.channelIds, ...(sent.runBy === "proposer" ? { login: "waiting", loginClaimExpiresAt: CLAIM_BY } : {}) } } } } as never;
  }) as typeof api.post;
  // Each card channel is read once on open: let those reads settle inside act.
  await act(async () => {
    render(
      <TestIntlProvider>
        <MemoryRouter initialEntries={["/s/server/channel/general"]}>
          <CreateExternalAgentFromCardDialog messageId={CARD_ID} metadata={metadata} action={action} onClose={() => undefined} onConfirmed={(out) => confirmed.push(out)} />
        </MemoryRouter>
      </TestIntlProvider>,
    );
  });
  return { calls, confirmed };
}

function resetCardStores() {
  // Unmounted first: a store reset under a mounted dialog is an update outside act.
  cleanup();
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useChannelAuthorityStore.setState({ byChannel: {} });
}

test("from a card: prefilled, the consent and Computer lines, no seat line, a channel they can't add to unticked with why; Create sends only that", async () => {
  try {
    const { calls, confirmed } = await renderFromCard("proposer");
    assert.equal((screen.getByTestId("external-agent-card-name") as HTMLInputElement).value, "deploy-bot");
    assert.match(screen.getByTestId("external-agent-card-consent").textContent ?? "", /@scout will run and control this agent and will get its login/);
    assert.match(screen.getByTestId("external-agent-card-dialog").textContent ?? "", /saved on the Computer where @scout runs/);
    assert.ok(screen.queryByTestId("external-agent-card-seat") === null, "no plan charges an agent a whole seat");
    assert.doesNotMatch(screen.getByTestId("external-agent-card-dialog").textContent ?? "", /seat/i);
    await waitFor(() => assert.equal(document.querySelector(`[data-channel-id="${CHANNEL_NO}"]`)?.getAttribute("data-state"), "unavailable"));
    assert.match(screen.getByTestId("external-agent-card-channel-reason").textContent ?? "", /can’t add members to this channel/);
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-agent-card-create"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await screen.findByTestId("external-agent-card-created");
    const sent = calls.find((call) => call.url === `/actions/${CARD_ID}/create-external-agent`);
    assert.deepEqual(sent?.body, { expectedConfirmationVersion: 2, name: "deploy-bot", description: "Ships releases", runBy: "proposer", channelIds: [CHANNEL_OK] });
    assert.equal(confirmed.length, 1, "the card takes the server's answer at once");
    assert.match(screen.getByTestId("external-agent-card-joined").textContent ?? "", /Joined #deploys/);
    // The concrete deadline from the result (Tenny cd557273), not "within 24 hours".
    const waiting = screen.getByTestId("external-agent-card-waiting").textContent ?? "";
    assert.match(waiting, /Waiting for @scout to claim its login, until .*2026/);
    assert.doesNotMatch(waiting, /24 hours/);
    assert.doesNotMatch(screen.getByTestId("external-agent-card-created").textContent ?? "", /connected/i);
  } finally {
    resetCardStores();
  }
});

test("from a card served without a confirmation version: Create sends version 1, the server's first, never 0 (#raft-architecture:#64 staging)", async () => {
  try {
    const { calls } = await renderFromCard("proposer", { servedWithoutVersion: true });
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-agent-card-create"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const sent = calls.find((call) => call.url === `/actions/${CARD_ID}/create-external-agent`);
    assert.equal((sent?.body as { expectedConfirmationVersion: number }).expectedConfirmationVersion, 1);
  } finally {
    resetCardStores();
  }
});

test("from a card: switched to signing it in themselves, it sends runBy human and shows the browser sign-in with the own-code warning", async () => {
  try {
    const { calls } = await renderFromCard("proposer");
    await act(async () => { fireEvent.click(screen.getByTestId("external-agent-card-run-by-human")); });
    assert.match(screen.getByTestId("external-agent-card-consent").textContent ?? "", /Only enter a code shown in your own terminal/);
    assert.doesNotMatch(screen.getByTestId("external-agent-card-dialog").textContent ?? "", /saved on the Computer/);
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-agent-card-create"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await screen.findByTestId("external-agent-card-sign-in-steps");
    assert.equal((calls[0]?.body as { runBy?: string }).runBy, "human");
    assert.match(screen.getByTestId("external-agent-card-login-start").textContent ?? "", /raft agent login start --server .* --agent 11111111-1111-4111-8111-111111111111/);
    assert.match(screen.getByTestId("external-agent-card-login-wait").textContent ?? "", /raft agent login wait .* --device-code/);
    assert.match(screen.getByTestId("external-agent-card-own-code").textContent ?? "", /Only enter a code shown in your own terminal/);
    assert.ok(screen.queryByTestId("external-agent-card-waiting") === null, "no claim to wait for");
  } finally {
    resetCardStores();
  }
});

test("from a card that asks for a person: no choice to hand the login to the agent", async () => {
  try {
    const { calls } = await renderFromCard("human");
    assert.ok(screen.queryByTestId("external-agent-card-run-by-proposer") === null, "no proposer choice");
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-agent-card-create"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await screen.findByTestId("external-agent-card-sign-in-steps");
    assert.equal((calls[0]?.body as { runBy?: string }).runBy, "human");
  } finally {
    resetCardStores();
  }
});

test("from a card: the Computer line stays when the proposer can't be found, and goes only for a known external one", async () => {
  try {
    await renderFromCard("proposer", { proposer: "unknown" });
    assert.match(screen.getByTestId("external-agent-card-dialog").textContent ?? "", /saved on the Computer where the agent that proposed it runs/);
    resetCardStores();
    await renderFromCard("proposer", { proposer: "external" });
    assert.doesNotMatch(screen.getByTestId("external-agent-card-dialog").textContent ?? "", /saved on the Computer/);
  } finally {
    resetCardStores();
  }
});

test("from a card: a name the rules refuse is said before sending; the server's 422 INVALID_NAME reads in words too", async () => {
  try {
    const { calls } = await renderFromCard("proposer");
    await act(async () => { fireEvent.change(screen.getByTestId("external-agent-card-name"), { target: { value: "bad name!" } }); });
    await act(async () => { fireEvent.click(screen.getByTestId("external-agent-card-create")); });
    assert.match(screen.getByTestId("external-agent-card-error").textContent ?? "", /\S/);
    assert.equal(calls.length, 0, "nothing sent for a name the rules refuse");
    resetCardStores();
    const refused = { response: { status: 422, data: { code: "INVALID_NAME", error: "Names ending in -assistant are reserved." } } };
    const second = await renderFromCard("proposer", { refuse: refused });
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-agent-card-create"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(second.calls.length, 1);
    assert.equal(screen.getByTestId("external-agent-card-error").textContent, "That name can’t be used for an agent. Choose another name.");
  } finally {
    resetCardStores();
  }
});
