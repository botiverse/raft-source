import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import api from "../src/api/client";
import type { ExternalInviteTracker } from "../src/analytics/externalInvites";
import { ExternalInviteSteps } from "../src/components/channel/ExternalInviteSteps";
import { useAuthStore } from "../src/store/authStore";
import type { ExternalInvitePreview } from "../src/components/channel/externalInvites";
import { TestIntlProvider } from "./helpers/intl";

// Invite People Outside (#wg-rbac:#125, design v5): the emails, one sentence
// of who gets what, then a review in two groups. "Invited by email" is
// everyone the send emails, plain rows with nothing to tell them apart: people
// outside the Server, Guests of another channel, the Server's members it adds
// to the channel, and members already in it (cindyz: they get the email too).
// "Not sent" says why (the channel's own Guest, already invited, not an
// email). No "Invite to connect their server" checkbox: every member is sent
// an invite of their own. Connecting a server of the viewer's own is the
// footer's "Connect your servers" link.
const CHANNEL_ID = "channel-1";
const OUTSIDER = "lena@contoso.com";
const GUEST_ELSEWHERE = "dana@vendor.com";
const MEMBER = "sam@acme.com";
const IN_CHANNEL_MEMBER = "kim@acme.com";
const OWN_GUEST = "vendor@contoso.com";
const PENDING = "ravi@globex.com";
const INVALID = "sam@";
const PREVIEW: ExternalInvitePreview = {
  valid: [OUTSIDER],
  duplicates: [OUTSIDER],
  invalid: [INVALID],
  alreadyPending: [PENDING],
  alreadyMembers: [MEMBER],
  alreadyInChannel: [IN_CHANNEL_MEMBER, OWN_GUEST],
  alreadyInChannelMembers: [IN_CHANNEL_MEMBER],
  guestsElsewhere: [{ email: GUEST_ELSEWHERE, channelName: "vendors" }],
  slotsLeft: 28,
};
const TYPED = [OUTSIDER, OUTSIDER, GUEST_ELSEWHERE, MEMBER, IN_CHANNEL_MEMBER, OWN_GUEST, PENDING, INVALID];

const tracker: ExternalInviteTracker = {
  opened: () => undefined,
  reviewed: () => undefined,
  backToInput: () => undefined,
  sendSucceeded: () => undefined,
  sendFailed: () => undefined,
  closed: () => undefined,
} as unknown as ExternalInviteTracker;

function setup(preview: ExternalInvitePreview = PREVIEW, onConnectServers?: () => void, { willBecomePrivate = false, onReviewed }: { willBecomePrivate?: boolean; onReviewed?: ExternalInviteTracker["reviewed"] } = {}) {
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: { invites: [], slotsLeft: 28 } }));
  const post = vi.spyOn(api, "post").mockImplementation(async (url: string) => {
    if (url === `/channels/${CHANNEL_ID}/external-invites/preview`) return { data: preview };
    if (url === `/channels/${CHANNEL_ID}/external-invites`) {
      return { data: { sent: [], added: [MEMBER], skipped: { duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [] } } };
    }
    throw new Error(`unexpected POST ${url}`);
  });
  const onSent = vi.fn();
  render(
    <TestIntlProvider>
      <ExternalInviteSteps
        channelId={CHANNEL_ID}
        channelName="launch"
        serverName="Acme"
        willBecomePrivate={willBecomePrivate}
        dismissLabel="Cancel"
        onDismiss={() => undefined}
        onSent={onSent}
        tracker={onReviewed ? { ...tracker, reviewed: onReviewed } : tracker}
        onConnectServers={onConnectServers}
      />
    </TestIntlProvider>,
  );
  return { post, onSent };
}

async function review(emails: string[] = TYPED) {
  fireEvent.change(screen.getByTestId("external-invite-emails"), { target: { value: emails.join("\n") } });
  fireEvent.click(screen.getByTestId("external-invite-next"));
  await screen.findByTestId("external-invite-review");
}

function sentBody(post: ReturnType<typeof setup>["post"]): Record<string, unknown> {
  const call = post.mock.calls.find(([url]) => url === `/channels/${CHANNEL_ID}/external-invites`);
  assert.ok(call, "the send went out");
  return call[1] as Record<string, unknown>;
}

/** A group's heading and its rows' text: the address, then why when it is not sent. */
function groupText(key: "invited" | "notSent"): { heading: string; rows: string[] } {
  const group = screen.getByTestId(`external-invite-review-group-${key}`);
  return {
    heading: within(group).getByRole("heading").textContent ?? "",
    rows: within(group).getAllByTestId("external-invite-review-row").map((row) => row.textContent ?? ""),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

test("step 1: one sentence of who gets what, no servers to check; the footer's Connect your servers link opens that dialog", async () => {
  const onConnectServers = vi.fn();
  setup(PREVIEW, onConnectServers);
  assert.equal(
    screen.getByTestId("external-invite-emails-audience").textContent,
    "They'll get an email to join, with or without a Raft account, and see only #launch, including its earlier messages.",
  );
  assert.ok(screen.queryByTestId("external-invite-emails-join-by-link") === null, "the one sentence replaces the link line");
  assert.ok(screen.queryByTestId("external-invite-servers") === null, "no servers to check beside the emails");
  const link = screen.getByTestId("external-invite-connect-servers");
  assert.equal(link.textContent, "Connect your other servers");
  fireEvent.click(link);
  assert.equal(onConnectServers.mock.calls.length, 1);
});

test("step 1: without a server the viewer can connect, there is no Connect your servers link", () => {
  setup(PREVIEW);
  assert.ok(screen.queryByTestId("external-invite-connect-servers") === null);
});

test("the review: everyone emailed is one plain list (members in the channel among them), the rest under Not sent with why; no checkbox", async () => {
  setup();
  await review();
  const invited = groupText("invited");
  assert.equal(invited.heading, "Invited by email");
  assert.deepEqual(invited.rows, [OUTSIDER, GUEST_ELSEWHERE, MEMBER, IN_CHANNEL_MEMBER], "plain rows: no note on any of them");
  const notSent = groupText("notSent");
  assert.equal(notSent.heading, "Not sent");
  assert.deepEqual(notSent.rows, [
    `${OWN_GUEST}Already in this channel`,
    `${PENDING}Already invited`,
    `${INVALID}Not an email address`,
  ]);
  assert.ok(screen.queryByTestId("external-invite-connect-member") === null, "no Invite to connect their server");
  assert.ok(screen.queryByRole("checkbox") === null);
  assert.doesNotMatch(screen.getByTestId("external-invite-review").textContent ?? "", /Invite to connect their server|added directly|Guest in #vendors/);
});

test("sending emails everyone in Invited by email, each member of the Server an invite of their own", async () => {
  const { post, onSent } = setup();
  await review();
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-send"));
  });
  await waitFor(() => assert.equal(onSent.mock.calls.length, 1));
  assert.deepEqual(sentBody(post), {
    emails: [OUTSIDER, GUEST_ELSEWHERE, MEMBER, IN_CHANNEL_MEMBER],
    connectInviteMemberEmails: [MEMBER, IN_CHANNEL_MEMBER],
  });
});

test("a member already in the channel, alone, is something to send: they are emailed", async () => {
  const preview: ExternalInvitePreview = {
    valid: [], duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [],
    alreadyInChannel: [IN_CHANNEL_MEMBER, OWN_GUEST], alreadyInChannelMembers: [IN_CHANNEL_MEMBER], guestsElsewhere: [], slotsLeft: 28,
  };
  const { post, onSent } = setup(preview);
  await review([IN_CHANNEL_MEMBER, OWN_GUEST]);
  assert.deepEqual(groupText("invited").rows, [IN_CHANNEL_MEMBER]);
  assert.deepEqual(groupText("notSent").rows, [`${OWN_GUEST}Already in this channel`]);
  assert.ok(screen.queryByTestId("external-invite-nothing-to-send") === null);
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-send"));
  });
  await waitFor(() => assert.equal(onSent.mock.calls.length, 1));
  assert.deepEqual(sentBody(post), { emails: [IN_CHANNEL_MEMBER], connectInviteMemberEmails: [IN_CHANNEL_MEMBER] });
});

test("only the channel's own Guest: nothing to send, no Invited by email group", async () => {
  const preview: ExternalInvitePreview = {
    valid: [], duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [],
    alreadyInChannel: [OWN_GUEST], alreadyInChannelMembers: [], guestsElsewhere: [], slotsLeft: 28,
  };
  const { post } = setup(preview);
  await review([OWN_GUEST]);
  assert.ok(screen.queryByTestId("external-invite-review-group-invited") === null);
  assert.ok(screen.getByTestId("external-invite-nothing-to-send"));
  assert.equal((screen.getByTestId("external-invite-send") as HTMLButtonElement).disabled, true);
  assert.equal(post.mock.calls.some(([url]) => url === `/channels/${CHANNEL_ID}/external-invites`), false, "no send");
});

test("the address the server names as the viewer's own (`self`) is under Not sent as \"That's you\", and the send leaves it out", async () => {
  const SELF = "mia@acme.com";
  // However the server files it otherwise (here also as a member in the channel), `self` wins.
  const preview: ExternalInvitePreview = {
    valid: [OUTSIDER], duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [MEMBER],
    alreadyInChannel: [SELF], alreadyInChannelMembers: [SELF], guestsElsewhere: [], self: [SELF], slotsLeft: 28,
  };
  const { post, onSent } = setup(preview);
  await review([OUTSIDER, MEMBER, SELF]);
  assert.deepEqual(groupText("invited").rows, [OUTSIDER, MEMBER]);
  assert.deepEqual(groupText("notSent").rows, [`${SELF}That's you`]);
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-send"));
  });
  await waitFor(() => assert.equal(onSent.mock.calls.length, 1));
  assert.deepEqual(sentBody(post), { emails: [OUTSIDER, MEMBER], connectInviteMemberEmails: [MEMBER] });
});

test("an older server sends no `self`: the signed-in account's own address (any case) is still Not sent, and left out of the send", async () => {
  useAuthStore.setState({ user: { id: "u-mia", email: "Mia@Acme.com" } } as never);
  const SELF = "mia@acme.com";
  const preview: ExternalInvitePreview = {
    valid: [OUTSIDER], duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [MEMBER],
    alreadyInChannel: [SELF], alreadyInChannelMembers: [SELF], guestsElsewhere: [], slotsLeft: 28,
  };
  const { post, onSent } = setup(preview);
  await review([OUTSIDER, MEMBER, SELF]);
  assert.deepEqual(groupText("invited").rows, [OUTSIDER, MEMBER]);
  assert.deepEqual(groupText("notSent").rows, [`${SELF}That's you`]);
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-send"));
  });
  await waitFor(() => assert.equal(onSent.mock.calls.length, 1));
  assert.deepEqual(sentBody(post), { emails: [OUTSIDER, MEMBER], connectInviteMemberEmails: [MEMBER] });
});

test("a public channel: only the Server's members invited leaves it public, so the review doesn't say it becomes private; one outsider does", async () => {
  const membersOnly: ExternalInvitePreview = {
    valid: [], duplicates: [], invalid: [], alreadyPending: [], alreadyMembers: [MEMBER],
    alreadyInChannel: [IN_CHANNEL_MEMBER], alreadyInChannelMembers: [IN_CHANNEL_MEMBER], guestsElsewhere: [], slotsLeft: 28,
  };
  const onReviewed = vi.fn();
  setup(membersOnly, undefined, { willBecomePrivate: true, onReviewed });
  assert.ok(screen.getByTestId("external-invite-private-warning"), "before the review, said as the rule");
  await review([MEMBER, IN_CHANNEL_MEMBER]);
  assert.ok(screen.queryByTestId("external-invite-private-warning") === null, "a member's invite leaves a public channel public (#16635)");
  // Counted as listed: both members emailed, the one in the channel too.
  assert.deepEqual(onReviewed.mock.calls[0]?.[0], { emails: 2, servers: 0, historyWarningShown: false, becomesPrivate: false });
  cleanup();
  vi.restoreAllMocks();

  const withOutsider: ExternalInvitePreview = { ...membersOnly, valid: [OUTSIDER] };
  setup(withOutsider, undefined, { willBecomePrivate: true });
  await review([OUTSIDER, MEMBER, IN_CHANNEL_MEMBER]);
  assert.equal(
    screen.getByTestId("external-invite-private-warning").textContent,
    "Inviting people from outside makes this channel private. Only its members will see it.",
  );
});
