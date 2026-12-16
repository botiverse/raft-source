import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { buildActionCardPresentation, buildActionCardSpec } from "@botiverse/raft-shared";
import type { ActionCardMetadata, ActionCardResult, StoredChannelInviteExternalAction } from "@botiverse/raft-shared";
import { resetActionCardShownForTest } from "../src/analytics/actionCards";
import api from "../src/api/client";
import LocalizedToastProvider from "../src/components/LocalizedToastProvider";
import { ActionCard } from "../src/components/actions/ActionCard";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import type { Server, ServerMember } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// The dialogs are deferred chunks: loaded once here, so the card's click renders them without waiting on the import.
await import("../src/components/channel/AddExternalMemberDialog");
await import("../src/components/channel/ConnectYourServersDialog");
await import("../src/features/agent/CreateExternalAgentFromCardDialog");

// An agent's channel:invite_external card (#wg-rbac:#123): its message carries
// how many addresses, never which. Everyone reads the card; only someone who
// may send the invites (the host's owner or admin: federateChannels) gets its
// buttons, Invite people (Connect servers on a card with none) and Decline.
// Invite people reads the addresses at the click
// (GET /actions/:id/external-invite-addresses) and opens the regular "Invite
// people outside" dialog with them; whatever is sent or connected there marks
// the card executed. A card with no addresses opens that dialog's "Connect
// your servers" straight away, with no Back, never the email step (with no
// server to connect, it says so). Done, it reads "Handled by <name>"
// whatever happened; declined (the card's close), "Declined by <name>".

Element.prototype.scrollIntoView ??= () => {};

const SERVER_ID = "server-1";
const JOINT = "44444444-4444-4444-8444-444444444444";
const messageId = "message-1";
const ADA = "22222222-2222-4222-8222-222222222222";
const ADDRESSES_URL = `/actions/${messageId}/external-invite-addresses`;
const EMAILS = ["lena@contoso.com", "sam@fabrikam.org"];

function member(userId: string, name: string, role: ServerMember["role"]): ServerMember {
  return { userId, name, displayName: name, role, email: null, description: null, avatarUrl: null, joinedAt: "2026-01-01T00:00:00Z" };
}

function inviteAction(addresses: number): StoredChannelInviteExternalAction {
  return { type: "channel:invite_external", channel: JOINT, addresses, draftHint: "Sam asked for their two reviewers." };
}

/** The card as the server serves it: the count on the action, the spec built from it (and from its result once done). */
function cardMetadata(addresses = 2, overrides: Partial<ActionCardMetadata> = {}, result?: ActionCardResult): ActionCardMetadata {
  const action = inviteAction(addresses);
  return {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    targetServerName: "Acme",
    state: "prepared",
    confirmationVersion: 1,
    requesterAgentId: "33333333-3333-4333-8333-333333333333",
    action,
    presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, { result }) as never },
    ...(result ? { result } : {}),
    ...overrides,
  };
}

function handled(addresses: number): ActionCardMetadata {
  const result: ActionCardResult = { kind: "external-invites", channelId: JOINT, addresses };
  return cardMetadata(addresses, { state: "executed", executedByUserId: ADA, executedByUserName: "Ada", executedAt: "2026-11-25T10:00:00.000Z" }, result);
}

function declined(addresses = 2): ActionCardMetadata {
  return cardMetadata(addresses, { state: "expired", closedAt: "2026-11-25T10:00:00.000Z", closedBy: { userId: ADA, handle: "ada" } });
}

/** `mine`: other servers of the viewer's (Ada owns Beta: a server she can connect to the joint channel). */
function seed(role: ServerMember["role"], { mine = [] as Server[] } = {}) {
  useAuthStore.setState({ user: { id: ADA, email: "ada@acme.com" } } as never);
  // The card is in the joint channel the server hosts.
  const jointServers = [{ serverId: SERVER_ID, serverName: "Acme", serverSlug: "acme", role: "host", status: "active" }];
  useChannelStore.setState({
    channels: [{ id: JOINT, serverId: SERVER_ID, name: "launch", type: "joint", jointRole: "host", joined: true, archivedAt: null, ...(mine.length > 0 ? { jointServers } : {}) }],
    dmChannels: [],
    channelActivity: {},
  } as never);
  const current = { id: SERVER_ID, slug: "acme", name: "Acme", plan: "pro", role, ownerId: "owner-1" } as Server;
  useServerStore.setState({ current, servers: [current, ...mine], members: [member(ADA, "Ada", role)], loadMembers: async () => {} });
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

const BETA = { id: "server-beta", slug: "beta", name: "Beta", plan: "pro", role: "owner", ownerId: ADA, avatarUrl: null } as Server;

/** Every GET the page makes; the card's addresses answered by `addresses`, the dialog's own reads with nothing. */
function recordGets(addresses: () => unknown = () => ({ data: { emails: EMAILS } })): string[] {
  const got: string[] = [];
  vi.spyOn(api, "get").mockImplementation((async (url: string) => {
    got.push(url);
    if (url === ADDRESSES_URL) return addresses();
    return { data: { invites: [], slotsLeft: 28, servers: [] } };
  }) as never);
  return got;
}

/** Every POST, with its body, answered by `answer`. */
function recordPosts(answer: (url: string, body: unknown) => unknown = () => ({ data: null })): Array<{ url: string; body: unknown }> {
  const posted: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(api, "post").mockImplementation((async (url: string, body: unknown) => {
    posted.push({ url, body });
    return answer(url, body);
  }) as never);
  return posted;
}

function renderCard(metadata: ActionCardMetadata) {
  return render(
    <TestIntlProvider>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/c/launch"]}>
          <ActionCard messageId={messageId} metadata={metadata} channelId={JOINT} />
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
}

const inviteButton = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('[data-action-card-frame-button="invite-external"]');
const declineButton = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('[data-action-card-frame-button="decline"]');
const title = (container: HTMLElement) => container.querySelector("[data-action-card-title]")?.textContent ?? "";
const statusLine = (container: HTMLElement) => container.querySelector("[data-action-card-status-line]")?.textContent ?? null;
const emailsField = () => screen.queryByTestId("external-invite-emails") as HTMLTextAreaElement | null;

const initialMessageState = useMessageStore.getState();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useMessageStore.setState(initialMessageState, true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} } as never);
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  resetActionCardShownForTest();
});

test("only the host's owner or admin gets the buttons; a member, a Guest and another server's copy read the card without them, and no one's render reads the addresses", () => {
  const got = recordGets();
  for (const role of ["owner", "admin"] as const) {
    seed(role);
    const { container, unmount } = renderCard(cardMetadata());
    assert.equal(title(container), "Invite 2 people to #launch");
    assert.equal(inviteButton(container)?.textContent, "Invite people", role);
    assert.equal(declineButton(container)?.textContent, "Decline", role);
    assert.equal(inviteButton(container)?.disabled, false);
    unmount();
  }
  seed("member");
  const asMember = renderCard(cardMetadata());
  assert.equal(title(asMember.container), "Invite 2 people to #launch", "everyone reads the card");
  assert.ok(inviteButton(asMember.container) === null && declineButton(asMember.container) === null, "a member gets no button");
  assert.equal(statusLine(asMember.container), "Only a Server owner or admin can invite people outside the server.");
  asMember.unmount();
  seed("guest");
  const asGuest = renderCard(cardMetadata());
  assert.ok(inviteButton(asGuest.container) === null && declineButton(asGuest.container) === null, "a Guest gets no button");
  asGuest.unmount();
  // Another server's copy of the joint channel: read only, whoever reads it.
  seed("owner");
  const peer = renderCard(cardMetadata(2, { sourceServerId: "server-2" as ActionCardMetadata["sourceServerId"] }));
  assert.ok(inviteButton(peer.container) === null && declineButton(peer.container) === null, "another server's copy has no button");
  assert.doesNotMatch(peer.container.textContent ?? "", /lena@|sam@/);
  assert.deepEqual(got.filter((url) => url === ADDRESSES_URL), [], "the addresses are read only on a click");
});

test("Invite people reads the addresses at the click and opens the invite dialog with them; closed, they are gone, and a second click reads them again", async () => {
  seed("admin");
  const got = recordGets();
  recordPosts();
  const { container } = renderCard(cardMetadata());
  assert.equal(got.filter((url) => url === ADDRESSES_URL).length, 0);
  assert.ok(emailsField() === null, "no dialog before the click");

  await act(async () => { fireEvent.click(inviteButton(container)!); });
  await waitFor(() => assert.ok(emailsField() !== null, "the invite dialog opens"));
  assert.equal(got.filter((url) => url === ADDRESSES_URL).length, 1);
  assert.equal(emailsField()!.value, "lena@contoso.com, sam@fabrikam.org", "the emails field is filled in");
  assert.ok(screen.getByTestId("add-external-member-dialog"));
  assert.doesNotMatch(container.textContent ?? "", /lena@|sam@/, "the card itself never shows them");

  // Cancel: the dialog and its addresses go; the card is still open.
  await act(async () => { fireEvent.click(screen.getByTestId("external-invite-dismiss")); });
  await waitFor(() => assert.ok(emailsField() === null));
  assert.ok(inviteButton(container) !== null, "still open");
  await act(async () => { fireEvent.click(inviteButton(container)!); });
  await waitFor(() => assert.ok(emailsField() !== null));
  assert.equal(got.filter((url) => url === ADDRESSES_URL).length, 2, "read again, never kept");
});

test("the read answering 404 (handled, declined or expired meanwhile, or the card's flag off) opens nothing and says so", async () => {
  seed("owner");
  recordGets(() => Promise.reject(Object.assign(new Error("Request failed"), { response: { status: 404, data: { code: "NOT_FOUND", error: "Card message not found" } } })));
  recordPosts();
  const { container } = renderCard(cardMetadata());
  await act(async () => { fireEvent.click(inviteButton(container)!); });
  await waitFor(() => assert.match(container.textContent ?? "", /This card can’t be opened now\. Reload to see where it stands\./));
  assert.ok(emailsField() === null, "no dialog");
  assert.ok(declineButton(container) !== null && !declineButton(container)!.disabled, "Decline still works");
});

test("a send from the dialog marks the card executed with its own channel and count, and it reads Handled by <name>", async () => {
  seed("admin");
  recordGets();
  const posted = recordPosts((url) => {
    if (url === `/channels/${JOINT}/external-invites/preview`) {
      return { data: { valid: EMAILS, duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [], alreadyInChannel: [], self: [], slotsLeft: 28 } };
    }
    if (url === `/channels/${JOINT}/external-invites`) {
      return { data: { sent: EMAILS.map((email, i) => ({ id: `invite-${i}`, email, expiresAt: "2026-12-25T00:00:00.000Z" })), added: [], skipped: { duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [] } } };
    }
    if (url === `/actions/${messageId}/mark-executed`) return { data: { messageId, metadata: handled(2) } };
    return { data: null };
  });
  const view = renderCard(cardMetadata());
  await act(async () => { fireEvent.click(inviteButton(view.container)!); });
  await waitFor(() => assert.ok(emailsField() !== null));
  // Next: the server checks the addresses; then the review's send.
  await act(async () => { fireEvent.submit(screen.getByTestId("external-invite-input")); });
  await screen.findByTestId("external-invite-review");
  assert.equal(posted.some((post) => post.url.endsWith("/mark-executed")), false, "nothing is marked before the send");
  await act(async () => { fireEvent.submit(screen.getByTestId("external-invite-review")); });
  await waitFor(() => assert.ok(posted.some((post) => post.url.endsWith("/mark-executed"))));
  const mark = posted.find((post) => post.url === `/actions/${messageId}/mark-executed`);
  assert.deepEqual(mark?.body, { result: { kind: "external-invites", channelId: JOINT, addresses: 2 }, expectedConfirmationVersion: 1 });
  assert.equal(posted.filter((post) => post.url.endsWith("/mark-executed")).length, 1, "once");

  // The card as the server answered it (the store would hand it down): Handled by Ada, no buttons.
  view.rerender(
    <TestIntlProvider>
      <LocalizedToastProvider>
        <MemoryRouter initialEntries={["/s/acme/c/launch"]}>
          <ActionCard messageId={messageId} metadata={handled(2)} channelId={JOINT} />
        </MemoryRouter>
      </LocalizedToastProvider>
    </TestIntlProvider>,
  );
  await waitFor(() => assert.ok(emailsField() === null, "the dialog closed with the send"));
  assert.match(statusLine(view.container) ?? "", /^Handled by Ada/);
  assert.ok(inviteButton(view.container) === null && declineButton(view.container) === null);
});

test("Handled by <name> reads the same for everyone whatever was done; a card with no addresses never says 0 of them", () => {
  for (const role of ["admin", "member"] as const) {
    seed(role);
    for (const addresses of [2, 0]) {
      const { container, unmount } = renderCard(handled(addresses));
      const line = statusLine(container) ?? "";
      assert.match(line, /^Handled by Ada/, `${role} ${addresses}`);
      assert.doesNotMatch(line, /Committed/);
      assert.equal(within(container).queryByText("Done") !== null, true);
      if (addresses === 0) assert.doesNotMatch(container.textContent ?? "", /0 address|0 people/);
      unmount();
    }
  }
});

const connectDialog = () => screen.queryByTestId("member-connect-dialog");
const markPosts = (posted: Array<{ url: string }>) => posted.filter((post) => post.url === `/actions/${messageId}/mark-executed`);

test("a card with no addresses asks to connect servers: no count in its words, its button Connect servers; with no server to connect, Connect your servers says so, with only Cancel", async () => {
  seed("owner");
  const got = recordGets(() => ({ data: { emails: [] } }));
  const posted = recordPosts();
  const { container } = renderCard(cardMetadata(0));
  assert.equal(title(container), "Connect your servers to #launch");
  assert.doesNotMatch(container.textContent ?? "", /\b0\b/);
  assert.equal(inviteButton(container)?.textContent, "Connect servers");
  await act(async () => { fireEvent.click(inviteButton(container)!); });
  const dialog = await screen.findByTestId("member-connect-dialog");
  assert.equal(got.filter((url) => url === ADDRESSES_URL).length, 1);
  assert.equal(
    screen.getByTestId("member-connect-empty").textContent,
    "You don't have a server that can connect to #launch. Servers you own or administer appear here.",
  );
  assert.ok(screen.queryByTestId("member-connect-submit") === null, "no Connect");
  assert.equal(within(dialog).queryAllByRole("checkbox").length, 0);
  assert.ok(screen.queryByTestId("add-external-member-dialog") === null && emailsField() === null, "never the email step");
  assert.equal(screen.getByTestId("member-connect-dismiss").textContent, "Cancel");

  await act(async () => { fireEvent.click(screen.getByTestId("member-connect-dismiss")); });
  await waitFor(() => assert.ok(connectDialog() === null));
  assert.ok(screen.queryByTestId("add-external-member-dialog") === null && emailsField() === null);
  assert.ok(inviteButton(container) !== null, "the card stays open");
  assert.deepEqual(markPosts(posted), [], "nothing marked");
});

test("Connect servers on a card with no addresses opens Connect your servers directly: no invite dialog beneath, no Back; Esc and × close it without marking the card", async () => {
  seed("owner", { mine: [BETA] });
  const got = recordGets(() => ({ data: { emails: [] } }));
  const posted = recordPosts();
  const { container } = renderCard(cardMetadata(0));
  await act(async () => { fireEvent.click(inviteButton(container)!); });
  const dialog = await screen.findByTestId("member-connect-dialog");
  assert.equal(got.filter((url) => url === ADDRESSES_URL).length, 1, "the card is still read at the click");
  assert.ok(screen.queryByTestId("add-external-member-dialog") === null && emailsField() === null, "no invite dialog beneath it");
  assert.match(dialog.textContent ?? "", /Beta/);
  assert.equal(screen.getByTestId("member-connect-dismiss").textContent, "Cancel", "nothing to go back to");
  assert.ok(within(dialog).queryByRole("button", { name: "Back" }) === null, "no Back");

  // Esc: closed, the card still open and not marked.
  await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });
  await waitFor(() => assert.ok(connectDialog() === null));
  assert.ok(screen.queryByTestId("add-external-member-dialog") === null, "Esc doesn't land on the invite dialog");
  assert.ok(inviteButton(container) !== null);

  // The ×: the same.
  await act(async () => { fireEvent.click(inviteButton(container)!); });
  const again = await screen.findByTestId("member-connect-dialog");
  await act(async () => { fireEvent.click(within(again).getByRole("button", { name: "Close" })); });
  await waitFor(() => assert.ok(connectDialog() === null));
  assert.ok(screen.queryByTestId("add-external-member-dialog") === null);
  assert.deepEqual(markPosts(posted), [], "closing marks nothing");
});

test("a server connected from that screen marks the card executed once, with no addresses, and the screen closes", async () => {
  seed("owner", { mine: [BETA] });
  recordGets(() => ({ data: { emails: [] } }));
  const posted = recordPosts((url) => {
    if (url === `/channels/${JOINT}/connect-my-servers`) return { data: { servers: [{ serverId: BETA.id, state: "connected" }] } };
    if (url === `/actions/${messageId}/mark-executed`) return { data: { messageId, metadata: handled(0) } };
    return { data: null };
  });
  const { container } = renderCard(cardMetadata(0));
  await act(async () => { fireEvent.click(inviteButton(container)!); });
  await screen.findByTestId("member-connect-dialog");
  await act(async () => { fireEvent.click(screen.getAllByRole("checkbox")[0]!); });
  await act(async () => { fireEvent.click(screen.getByTestId("member-connect-submit")); });
  await waitFor(() => assert.equal(markPosts(posted).length, 1));
  assert.deepEqual(posted.filter((post) => post.url.includes("connect")).map((post) => post.url), [`/channels/${JOINT}/connect-my-servers`]);
  assert.deepEqual(markPosts(posted)[0]!.body, { result: { kind: "external-invites", channelId: JOINT, addresses: 0 }, expectedConfirmationVersion: 1 });
  await waitFor(() => assert.ok(connectDialog() === null, "connected: the screen closes"));
  assert.ok(screen.queryByTestId("add-external-member-dialog") === null);
  assert.equal(markPosts(posted).length, 1, "once");
});

test("a card with addresses still opens the invite dialog on its emails, even for a viewer with a server to connect", async () => {
  seed("owner", { mine: [BETA] });
  recordGets();
  recordPosts();
  const { container } = renderCard(cardMetadata(2));
  await act(async () => { fireEvent.click(inviteButton(container)!); });
  await waitFor(() => assert.ok(emailsField() !== null));
  assert.equal(emailsField()!.value, "lena@contoso.com, sam@fabrikam.org");
  assert.ok(connectDialog() === null, "not the server screen");
  assert.ok(screen.getByTestId("external-invite-connect-servers"), "Connect your servers is its footer link, as before");
});

test("Decline closes the card through its close; it then reads Declined by <name> for everyone, with no button", async () => {
  seed("admin");
  recordGets();
  const posted = recordPosts((url) => (url === `/actions/${messageId}/close` ? { data: { messageId, metadata: declined() } } : { data: null }));
  const view = renderCard(cardMetadata());
  await act(async () => { fireEvent.click(declineButton(view.container)!); });
  await waitFor(() => assert.ok(posted.some((post) => post.url === `/actions/${messageId}/close`)));
  assert.equal(posted.some((post) => post.url.includes("external-invite")), false, "nothing is sent");
  cleanup();

  for (const role of ["admin", "member"] as const) {
    seed(role);
    const { container, unmount } = renderCard(declined());
    assert.match(statusLine(container) ?? "", /^Declined by Ada/, role);
    assert.equal(within(container).queryByText("Closed") !== null, true, "its status: the closed word every closable card uses");
    assert.ok(within(container).queryByText("Expired") === null, "not Expired");
    assert.ok(inviteButton(container) === null && declineButton(container) === null);
    unmount();
  }
});

// action-card.v1 schemaVersion 11: the spec may hold these buttons itself, Invite people as an `open` of intent
// invite_external and Decline as a `close`. The frame then draws none of its own for it, and runs the spec's.

const msg = (key: string, en: string) => ({ key, text: { en } });
const SPEC_INVITE = { type: "Button", props: { label: msg("actionCard.test.invitePeople", "Invite people"), action: { kind: "open", intent: "invite_external" }, emphasis: "primary" } };
const SPEC_DECLINE = { type: "Button", props: { label: msg("actionCard.test.notNow", "Not now"), action: { kind: "close" } } };

/** The card with `buttons` in its spec, in an actions row after the body. */
function withSpecButtons(metadata: ActionCardMetadata, buttons: Record<string, unknown>): ActionCardMetadata {
  const card = structuredClone(metadata.presentation!.card) as unknown as { spec: { root: string; elements: Record<string, { children?: string[] }> } };
  card.spec.elements.specActions = { type: "Stack", props: { direction: "row", wrap: true, role: "actions" }, children: Object.keys(buttons) } as never;
  Object.assign(card.spec.elements, buttons);
  const root = card.spec.elements[card.spec.root]!;
  root.children = [...(root.children ?? []), "specActions"];
  return { ...metadata, presentation: { ...metadata.presentation!, card: card as never } };
}

const specButton = (container: HTMLElement, kind: "open" | "close") => container.querySelector<HTMLButtonElement>(`[data-action-card-button="${kind}"]`);
const UNDO_WAIT = { timeout: 4000 };

/** Every card the frame applied (useApplyActionCardMutation), as the message store receives it. */
function recordApplied(): unknown[] {
  const applied: unknown[] = [];
  useMessageStore.setState({ updateMessage: ((patch: { actionMetadata?: unknown }) => { applied.push(patch.actionMetadata); }) as never });
  return applied;
}

test("a spec with its own Invite people and close: the frame draws neither of its own; with only a close, the frame keeps its Invite people", () => {
  seed("owner");
  recordGets();
  const both = renderCard(withSpecButtons(cardMetadata(), { invite: SPEC_INVITE, decline: SPEC_DECLINE }));
  assert.ok(inviteButton(both.container) === null && declineButton(both.container) === null, "no frame button");
  assert.equal(specButton(both.container, "open")?.textContent, "Invite people");
  assert.equal(specButton(both.container, "close")?.textContent, "Not now", "worded by its label");
  both.unmount();
  const closeOnly = renderCard(withSpecButtons(cardMetadata(), { decline: SPEC_DECLINE }));
  assert.ok(inviteButton(closeOnly.container) !== null, "the frame's Invite people stays");
  assert.ok(declineButton(closeOnly.container) === null, "the frame's Decline goes");
  closeOnly.unmount();
  // Today's card (no button in its spec): the frame's two, as before.
  const today = renderCard(cardMetadata());
  assert.ok(inviteButton(today.container) !== null && declineButton(today.container) !== null);
});

test("a member reads a spec with Invite people and a close without either button", () => {
  seed("member");
  recordGets();
  const { container } = renderCard(withSpecButtons(cardMetadata(), { invite: SPEC_INVITE, decline: SPEC_DECLINE }));
  assert.ok(specButton(container, "open") === null && specButton(container, "close") === null);
  assert.ok(inviteButton(container) === null && declineButton(container) === null);
});

test("the spec's Invite people reads the addresses at the press: with some, the invite dialog on them; with none, Connect your servers", async () => {
  seed("admin");
  const got = recordGets();
  recordPosts();
  const withAddresses = renderCard(withSpecButtons(cardMetadata(2), { invite: SPEC_INVITE }));
  await act(async () => { fireEvent.click(specButton(withAddresses.container, "open")!); });
  await waitFor(() => assert.ok(emailsField() !== null, "the invite dialog opens"));
  assert.equal(emailsField()!.value, "lena@contoso.com, sam@fabrikam.org");
  assert.equal(got.filter((url) => url === ADDRESSES_URL).length, 1);
  cleanup();
  vi.restoreAllMocks();

  seed("owner", { mine: [BETA] });
  const gotNone = recordGets(() => ({ data: { emails: [] } }));
  recordPosts();
  const none = renderCard(withSpecButtons(cardMetadata(0), { invite: SPEC_INVITE }));
  await act(async () => { fireEvent.click(specButton(none.container, "open")!); });
  await screen.findByTestId("member-connect-dialog");
  assert.equal(gotNone.filter((url) => url === ADDRESSES_URL).length, 1);
  assert.ok(emailsField() === null, "never the email step");
});

test("the spec's close waits for its Undo (Undo sends nothing), then posts the close once, and the card it answers is drawn", async () => {
  seed("admin");
  recordGets();
  const applied = recordApplied();
  const posted = recordPosts((url) => (url === `/actions/${messageId}/close` ? { data: { messageId, metadata: declined() } } : { data: null }));
  const { container } = renderCard(withSpecButtons(cardMetadata(), { decline: SPEC_DECLINE }));
  fireEvent.click(specButton(container, "close")!);
  assert.match(container.querySelector("[data-question-submit-waiting]")?.textContent ?? "", /^Closed.*Undo$/, "Closed · Undo in its place");
  assert.equal(container.querySelector("[data-question-submit-status]")?.textContent, "Closed", "said aloud");
  assert.ok(inviteButton(container)?.disabled, "the card's other buttons wait");
  fireEvent.click(within(container).getByRole("button", { name: "Undo" }), { detail: 1 });
  assert.ok(specButton(container, "close") !== null, "the close is back");
  await new Promise((done) => setTimeout(done, 1700));
  assert.deepEqual(posted.filter((post) => post.url.endsWith("/close")), [], "Undo: nothing sent");

  fireEvent.click(specButton(container, "close")!);
  await waitFor(() => assert.equal(posted.filter((post) => post.url === `/actions/${messageId}/close`).length, 1), UNDO_WAIT);
  assert.equal(posted.find((post) => post.url.endsWith("/close"))?.body, undefined, "no body");
  await waitFor(() => assert.deepEqual(applied, [declined()]));
  assert.equal(container.querySelector("[data-question-submit-status]")?.textContent, "", "the wait is over");
});

test("a close on a card that had already ended (200 alreadyEnded) draws the card as the server has it, and says nothing of its own", async () => {
  seed("admin");
  recordGets();
  const applied = recordApplied();
  recordPosts((url) => (url === `/actions/${messageId}/close` ? { data: { messageId, metadata: handled(2), alreadyEnded: true } } : { data: null }));
  const { container } = renderCard(withSpecButtons(cardMetadata(), { decline: SPEC_DECLINE }));
  fireEvent.click(specButton(container, "close")!);
  await waitFor(() => assert.deepEqual(applied, [handled(2)]), UNDO_WAIT);
  assert.equal(container.querySelector("[data-question-submit-status]")?.textContent, "", "no Closed of its own");
  assert.ok(container.querySelector("[data-question-submit-waiting]") === null, "no Undo");
  assert.doesNotMatch(container.textContent ?? "", /couldn|failed/i, "no error");
});

test("403: the server's sentence, and the close is no longer offered", async () => {
  seed("admin");
  recordGets();
  const sentence = "Only a Server owner or admin can decline this invite.";
  recordPosts((url) => (url === `/actions/${messageId}/close`
    ? Promise.reject(Object.assign(new Error("Request failed"), { response: { status: 403, data: { code: "FORBIDDEN", error: sentence } } }))
    : { data: null }));
  const { container } = renderCard(withSpecButtons(cardMetadata(), { decline: SPEC_DECLINE }));
  fireEvent.click(specButton(container, "close")!);
  await waitFor(() => assert.match(container.textContent ?? "", new RegExp(sentence.replace(/\./g, "\\."))), UNDO_WAIT);
  assert.ok(specButton(container, "close") === null, "not offered again");
});

test("409 (frozen, or a type with no close): the server's sentence, and the card is read again", async () => {
  seed("admin");
  const got = recordGets();
  const frozen = cardMetadata(2, { state: "frozen" });
  vi.mocked(api.get).mockImplementation((async (url: string) => {
    got.push(url);
    if (url === `/messages/context/${messageId}`) return { data: { targetMessageId: messageId, messages: [{ id: messageId, actionMetadata: frozen }] } };
    return { data: { invites: [], slotsLeft: 28, servers: [] } };
  }) as never);
  const applied = recordApplied();
  const sentence = "This card is being moved with its conversation; try again shortly";
  recordPosts((url) => (url === `/actions/${messageId}/close`
    ? Promise.reject(Object.assign(new Error("Request failed"), { response: { status: 409, data: { code: "BAD_STATE", error: sentence } } }))
    : { data: null }));
  const { container } = renderCard(withSpecButtons(cardMetadata(), { decline: SPEC_DECLINE }));
  fireEvent.click(specButton(container, "close")!);
  await waitFor(() => assert.ok((container.textContent ?? "").includes(sentence)), UNDO_WAIT);
  await waitFor(() => assert.deepEqual(applied, [frozen]));
  assert.ok(got.includes(`/messages/context/${messageId}`));
  assert.ok(specButton(container, "close") !== null, "still offered: a 409 is not this viewer's refusal");
});

test("leaving the page while the spec's close waits sends it at once, as a request that outlives the page", async () => {
  seed("admin");
  recordGets();
  const posted = recordPosts();
  const sent: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: unknown, init: RequestInit) => {
    sent.push({ url: String(url), init });
    return new Response(JSON.stringify({ messageId, metadata: declined() }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const { container } = renderCard(withSpecButtons(cardMetadata(), { decline: SPEC_DECLINE }));
  fireEvent.click(specButton(container, "close")!);
  await act(async () => { window.dispatchEvent(new window.Event("pagehide")); });
  await waitFor(() => assert.equal(sent.length, 1));
  assert.match(sent[0]!.url, new RegExp(`/actions/${messageId}/close$`));
  assert.equal(sent[0]!.init.keepalive, true);
  await new Promise((done) => setTimeout(done, 1700));
  assert.equal(sent.length, 1, "once");
  assert.deepEqual(posted.filter((post) => post.url.endsWith("/close")), []);
  vi.unstubAllGlobals();
});

// The same frame, an agent:create_external card (#raft-architecture:#63; schemaVersion 15, #64 50792a74): its spec's
// Create agent is the card's execute (one tap: POST /execute, the card as proposed), and its secondary
// (`open` create_external_agent) is a button this web runs, no longer Reload, and opens the external agent dialog
// from the card (never the hosted agent dialog), with the consent line.
test("an agent:create_external card's Create agent executes the card; Edit or sign in myself opens the external agent dialog", async () => {
  recordGets(() => ({ data: {} }));
  seed("owner");
  const proposer = "33333333-3333-4333-8333-333333333333";
  const action = { type: "agent:create_external" as const, name: "deploy-bot", runBy: "proposer" as const, channels: [] };
  const metadata: ActionCardMetadata = {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    state: "prepared",
    confirmationVersion: 1,
    requesterAgentId: proposer,
    action,
    presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, { requesterAgentId: proposer, names: { agents: { [proposer]: "scout" } } }) as never },
  };
  const posted = recordPosts(() => ({ data: { messageId, metadata } }));
  const { container } = renderCard(metadata);
  assert.match(container.textContent ?? "", /will run and control this agent and will get its login/, "the consent line on the card");
  assert.doesNotMatch(container.textContent ?? "", /Uses 1 seat/, "no seat line on the card");
  assert.doesNotMatch(container.textContent ?? "", /Reload/);
  const edit = [...container.querySelectorAll("button")].find((button) => button.textContent === "Edit or sign in myself");
  assert.ok(edit !== undefined, "Edit or sign in myself is a button, not Reload");
  await act(async () => { fireEvent.click(edit!); });
  const dialog = await screen.findByTestId("external-agent-card-dialog");
  assert.match(dialog.textContent ?? "", /will run and control this agent and will get its login/);
  assert.ok(screen.queryByTestId("create-agent-dialog") === null, "never the hosted agent dialog");
  const writes = () => posted.filter((post) => !post.url.endsWith("/event")).map((post) => post.url);
  assert.deepEqual(writes(), [], "opening the dialog sends nothing but its funnel event");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

  const create = [...container.querySelectorAll("button")].find((button) => button.textContent === "Create agent");
  assert.ok(create !== undefined, "Create agent is a button");
  await act(async () => { fireEvent.click(create!); });
  await waitFor(() => assert.deepEqual(writes(), [`/actions/${messageId}/execute`]));
});

// A member without createAgents (#raft-architecture:#64 staging): the server would refuse the create
// (403 MISSING_CREATE_AGENTS_CAPABILITY, actionCardAuthority: createAgents), so the card says why up front, as an
// agent:create card does, and draws no Create agent (DS Cards in messages: no button the reader can't use).
test("an agent:create_external card read by a member without createAgents: no Create agent, and the line says why", async () => {
  recordGets(() => ({ data: {} }));
  const posted = recordPosts();
  seed("member");
  const proposer = "33333333-3333-4333-8333-333333333333";
  const action = { type: "agent:create_external" as const, name: "deploy-bot", runBy: "proposer" as const, channels: [] };
  const metadata: ActionCardMetadata = {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    state: "prepared",
    confirmationVersion: 1,
    requesterAgentId: proposer,
    action,
    presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, { requesterAgentId: proposer, names: { agents: { [proposer]: "scout" } } }) as never },
  };
  const { container } = renderCard(metadata);
  assert.equal([...container.querySelectorAll("button")].find((button) => button.textContent === "Create agent"), undefined, "no Create agent");
  assert.equal(statusLine(container), "You need the Create Agents permission — ask a Server owner or admin to run this.");
  assert.ok(screen.queryByTestId("external-agent-card-dialog") === null, "nothing opens");
  assert.deepEqual(posted, [], "nothing is sent");
});

// Done, with the login handed to the proposer still waiting: the server's card spec draws Cancel login in its result
// (`open` cancel_external_agent_login, schemaVersion 14), a button this web runs (no Reload). Pressed, it asks first;
// only on Confirm does it cancel by the card (POST /actions/:id/external-agent-login/cancel, no body).
test("a done agent:create_external card's Cancel login asks, then cancels the waiting login by the card", async () => {
  recordGets(() => ({ data: {} }));
  const posted = recordPosts(() => ({ data: { login: "cancelled", alreadyCancelled: false } }));
  seed("owner");
  const proposer = "33333333-3333-4333-8333-333333333333";
  const action = { type: "agent:create_external" as const, name: "deploy-bot", runBy: "proposer" as const, channels: [] };
  const result: ActionCardResult = {
    kind: "external-agent", id: "55555555-5555-4555-8555-555555555555", name: "deploy-bot", runBy: "proposer", channelIds: [],
    login: "waiting", loginClaimExpiresAt: "2026-12-11T10:00:00.000Z",
  };
  const metadata: ActionCardMetadata = {
    kind: "action-card",
    sourceServerId: SERVER_ID as ActionCardMetadata["sourceServerId"],
    state: "executed",
    confirmationVersion: 1,
    requesterAgentId: proposer,
    executedByUserId: ADA,
    executedByUserName: "Ada",
    executedAt: "2026-12-10T10:00:00.000Z",
    action,
    result,
    presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, { result, requesterAgentId: proposer, names: { agents: { [proposer]: "scout" } } }) as never },
  };
  const { container } = renderCard(metadata);
  // Done, the card folds; opened, its result shows.
  fireEvent.click(screen.getByRole("button", { name: "Show or hide details" }));
  const cancel = [...container.querySelectorAll("button")].find((button) => button.textContent === "Cancel login");
  assert.ok(cancel !== undefined, "Cancel login is a button, not Reload");
  assert.doesNotMatch(container.textContent ?? "", /Reload/);
  await act(async () => { fireEvent.click(cancel!); });
  const confirm = await screen.findByTestId("external-agent-cancel-login-confirm");
  assert.deepEqual(posted.filter((post) => post.url.includes("external-agent-login")), [], "nothing is sent before Confirm");
  await act(async () => { fireEvent.click(confirm); });
  await waitFor(() => assert.deepEqual(posted.filter((post) => post.url.includes("external-agent-login")).map((post) => post.url),
    [`/actions/${messageId}/external-agent-login/cancel`]));
});
