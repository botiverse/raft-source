// Hand over a Computer, the designation half (#599 PR B): on the Computer page the Attached by (or an
// owner/admin) gets Hand over, whose dialog offers only owners and admins other than the Attached by and
// warns, naming the Computer, that the Attached by's Claude and Codex sign-ins there stay in use; below
// the handover version, "upgrade this Computer first" with the minimum stands in its place; a pending
// handover shows to whom, with Cancel handover for those who may and Decline for its designee. The Leave
// dialog names the Computers you handed over and says to sign out on them. The API is stubbed.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { COMPUTER_HANDOVER_MIN_COMPUTER_VERSION } from "@botiverse/raft-shared";
import type { ComputerHandoverState, MemberRemovalImpact } from "@botiverse/raft-shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createIntl } from "react-intl";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";

import api from "../src/api/client";
import { deviceLoginApproveLabel, deviceLoginConfirmTitle, grantChoices } from "../src/components/auth/deviceLoginApproval";
import type { DeviceLoginGrant } from "../src/components/auth/deviceLoginApproval";
import { en } from "../src/i18n/messages/en";
import { ComputerHandoverButton } from "../src/features/computer/ComputerHandoverButton";
import { ComputerHandoverNotice } from "../src/features/computer/ComputerHandoverNotice";
import type { ComputerHandover } from "../src/features/computer/useComputerHandover";
import { DangerZoneSection } from "../src/features/settings/server/DangerZoneSection";
import { IntlProviderWrapper } from "../src/i18n/IntlProviderWrapper";
import { LocaleProvider } from "../src/i18n/LocaleProvider";
import { useAuthStore } from "../src/store/authStore";
import type { Machine } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";

const SERVER = "11111111-1111-4111-8111-111111111111";
const ATTACHER = "22222222-2222-4222-8222-222222222222";
const ADMIN = "33333333-3333-4333-8333-333333333333";
const MEMBER = "44444444-4444-4444-8444-444444444444";
const OWNER = "55555555-5555-4555-8555-555555555555";
const originalGet = api.get;

afterEach(() => {
  cleanup();
  api.get = originalGet;
  useAuthStore.setState({ user: null } as never);
  useServerStore.setState({ current: null, members: [] } as never);
});

function wrap(children: React.ReactNode) {
  return render(
    <LocaleProvider>
      <IntlProviderWrapper>
        <MemoryRouter initialEntries={["/s/home/computers"]}>{children}</MemoryRouter>
      </IntlProviderWrapper>
    </LocaleProvider>,
  );
}

function signIn(userId: string) {
  useAuthStore.setState({ user: { id: userId } } as never);
  useServerStore.setState({
    current: { id: SERVER, name: "Home", slug: "home", role: "member" },
    members: [
      { userId: ATTACHER, name: "attacher", displayName: "Attacher", role: "member" },
      { userId: ADMIN, name: "ada", displayName: "Ada Admin", role: "admin" },
      { userId: MEMBER, name: "pat", displayName: "Plain Member", role: "member" },
      { userId: OWNER, name: "olga", displayName: "Olga Owner", role: "owner" },
    ],
  } as never);
}

const machine = {
  id: "m-1",
  name: "studio-mac",
  isComputer: true,
  // Registered by its Attached by: accepting moves the machine row too.
  userId: ATTACHER,
  creator: { type: "human", id: ATTACHER, name: "attacher", displayName: "Attacher", avatarUrl: null, gravatarHash: "" },
} as unknown as Machine;

const READY: ComputerHandoverState = {
  handover: null, canDesignate: true, canCancel: false, upgradeRequired: false, minimumComputerVersion: COMPUTER_HANDOVER_MIN_COMPUTER_VERSION,
};
const PENDING: ComputerHandoverState = {
  ...READY,
  handover: { id: "h-1", to: { id: ADMIN, name: "ada", displayName: "Ada Admin" }, fromUserId: ATTACHER, createdBy: ATTACHER, createdAt: "2026-11-23T10:00:00Z", expiresAt: "2026-11-24T10:00:00Z" },
};

function handoverOf(state: ComputerHandoverState) {
  const calls = { designate: [] as string[], cancel: 0 };
  const handover: ComputerHandover = {
    state,
    designate: async (toUserId) => { calls.designate.push(toUserId); },
    cancel: async () => { calls.cancel += 1; },
  };
  return { handover, calls };
}

test("the Attached by hands it over: the dialog offers owners and admins only, warns about their sign-ins on that Computer, and sends the one chosen", async () => {
  signIn(ATTACHER);
  const { handover, calls } = handoverOf(READY);
  wrap(<ComputerHandoverButton machine={machine} handover={handover} />);
  fireEvent.click(screen.getByTestId("computer-hand-over"));

  const dialog = await screen.findByTestId("hand-over-computer-dialog");
  assert.match(dialog.textContent ?? "", /Hand over this Computer/);
  assert.match(screen.getByTestId("hand-over-sign-ins").textContent ?? "", /Your Claude and Codex sign-ins on studio-mac stay in use there after the handover: sign out of them on that machine\./);
  assert.match(screen.getByTestId("hand-over-registrant").textContent ?? "", /registered to the person who attached it, so it becomes registered to the new person too: they can then delete this Computer, they hold adoption rights on it, its old machine key, if it had one, is retired and stays refused, it appears in their legacy machines list, and they are the person named to ask when someone can't view an agent's context on it\./);
  assert.match(screen.getByTestId("hand-over-how").textContent ?? "", /raft-computer handover accept \/home on that machine/);

  const input = screen.getByTestId("hand-over-person");
  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await screen.findByTestId(`hand-over-person-${ADMIN}`);
  assert.ok(screen.getByTestId(`hand-over-person-${OWNER}`));
  assert.ok(screen.queryByTestId(`hand-over-person-${MEMBER}`) === null, "a plain member can't attach a Computer here");
  assert.ok(screen.queryByTestId(`hand-over-person-${ATTACHER}`) === null, "not the Attached by");

  fireEvent.click(screen.getByTestId(`hand-over-person-${ADMIN}`));
  fireEvent.click(screen.getByTestId("hand-over-confirm"));
  await waitFor(() => assert.deepEqual(calls.designate, [ADMIN]));
});

test("an admin handing over someone else's Computer is told the Attached by's sign-ins stay in use", async () => {
  signIn(OWNER);
  const { handover } = handoverOf(READY);
  wrap(<ComputerHandoverButton machine={machine} handover={handover} />);
  fireEvent.click(screen.getByTestId("computer-hand-over"));
  await screen.findByTestId("hand-over-computer-dialog");
  assert.match(screen.getByTestId("hand-over-sign-ins").textContent ?? "", /Attacher's Claude and Codex sign-ins on studio-mac stay in use/);
});

test("below the handover version there is no Hand over: upgrade this Computer first, with the minimum, stands in its place", () => {
  signIn(ATTACHER);
  const { handover } = handoverOf({ ...READY, upgradeRequired: true });
  wrap(<><ComputerHandoverButton machine={machine} handover={handover} /><ComputerHandoverNotice handover={handover} /></>);
  assert.ok(screen.queryByTestId("computer-hand-over") === null, "not shown");
  assert.equal(
    screen.getByTestId("computer-handover-upgrade-first").textContent,
    `Upgrade this Computer first: handing it over needs Raft Computer ${COMPUTER_HANDOVER_MIN_COMPUTER_VERSION} or later.`,
  );
});

test("a pending handover shows to whom; Cancel handover only for those who may, Decline for its designee", async () => {
  signIn(MEMBER);
  const viewer = handoverOf({ ...PENDING, canDesignate: false });
  const { unmount } = wrap(<ComputerHandoverNotice handover={viewer.handover} />);
  assert.match(screen.getByTestId("computer-handover-pending").textContent ?? "", /Handing over to Ada Admin/);
  assert.ok(screen.queryByTestId("computer-handover-cancel") === null, "not shown");
  unmount();

  signIn(ATTACHER);
  const attacher = handoverOf({ ...PENDING, canCancel: true });
  const second = wrap(<ComputerHandoverNotice handover={attacher.handover} />);
  fireEvent.click(screen.getByTestId("computer-handover-cancel"));
  assert.equal(screen.getByTestId("computer-handover-cancel").textContent, "Cancel handover");
  await waitFor(() => assert.equal(attacher.calls.cancel, 1));
  second.unmount();

  signIn(ADMIN);
  const designee = handoverOf({ ...PENDING, canDesignate: true, canCancel: true });
  wrap(<ComputerHandoverNotice handover={designee.handover} />);
  assert.match(screen.getByTestId("computer-handover-pending").textContent ?? "", /Handing over to you.*raft-computer handover accept \/home on this machine.*Claude and Codex sign-ins to your own/);
  assert.equal(screen.getByTestId("computer-handover-cancel").textContent, "Decline");
});

test("leave: the dialog names the Computers you handed over and says to sign out of Claude and Codex there; leaving is not held back", async () => {
  signIn(ATTACHER);
  const impact: MemberRemovalImpact = {
    computers: 0, agents: 0, othersAgents: 0, computerNames: [], blocking: false, attachedComputers: [],
    handedOverComputers: [{ id: "c-1", machineId: "m-1", name: "studio-mac" }, { id: "c-2", machineId: "m-2", name: "build-box" }],
  };
  api.get = (async (url: string) => {
    if (url.endsWith("/removal-impact")) return { data: impact };
    throw new Error(`Unexpected GET ${url}`);
  }) as typeof api.get;
  wrap(<DangerZoneSection />);
  fireEvent.click(screen.getByTestId("server-danger-leave-button"));
  const note = await screen.findByTestId("member-removal-impact-handed-over");
  assert.equal(
    note.textContent,
    "You handed over studio-mac and build-box here. Your Claude and Codex sign-ins on them stay in use: sign out of them on each machine.",
  );
  assert.equal((screen.getByTestId("server-leave-confirm-button") as HTMLButtonElement).disabled, false);
});

test("the approval page for raft-computer handover accept: the designee sees which Computer becomes theirs and picks it; anyone else has nothing to approve", () => {
  const intl = createIntl({ locale: "en", messages: en });
  const requester = { machineName: "studio-mac", hostname: "studio", os: "macOS" };
  const mine: DeviceLoginGrant = { kind: "computer_migrate", ...requester, handover: { serverId: SERVER, serverName: "Home", computerName: "studio-mac" } };
  const notMine: DeviceLoginGrant = { kind: "computer_migrate", ...requester, handover: null };
  assert.equal(deviceLoginConfirmTitle(intl.formatMessage, mine), "Hand over studio-mac on Home to you");
  assert.deepEqual(grantChoices(mine), [{ id: SERVER, label: "Home", detail: "studio-mac", mono: false }]);
  assert.equal(deviceLoginApproveLabel(intl.formatMessage, mine, false), "Take it over");
  assert.equal(deviceLoginConfirmTitle(intl.formatMessage, notMine), "This Computer isn't being handed over to you");
  assert.deepEqual(grantChoices(notMine), []);
  // A plain migrate grant is unchanged: its servers to pick from.
  const plain: DeviceLoginGrant = { kind: "computer_migrate", ...requester, servers: [{ id: SERVER, slug: "home", name: "Home" }] };
  assert.deepEqual(grantChoices(plain), [{ id: SERVER, label: "Home", detail: "/home", mono: true }]);
  assert.equal(deviceLoginApproveLabel(intl.formatMessage, plain, false), "Move it over");
});
