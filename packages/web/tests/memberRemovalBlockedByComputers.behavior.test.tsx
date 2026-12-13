// Leaving a server, or an owner or admin removing someone, waits while the
// person is the Attached by of Computers there (server 409
// `member_has_computer`; the removal-impact read lists them): the Leave dialog
// lists them with Delete Computer and keeps Leave disabled; the Remove dialog
// lists them, each saying it can't be reconnected, and its one confirm,
// Disconnect these computers and remove, names exactly those Computers. Without any, both dialogs confirm as before. The
// API is stubbed at the axios client.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { MemberRemovalImpact } from "@botiverse/raft-shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";

import api from "../src/api/client";
import { HumanProfileActions } from "../src/components/member/HumanProfileActions";
import { DangerZoneSection } from "../src/features/settings/server/DangerZoneSection";
import { IntlProviderWrapper } from "../src/i18n/IntlProviderWrapper";
import { LocaleProvider } from "../src/i18n/LocaleProvider";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";

const SERVER = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";
const MEMBER = "33333333-3333-4333-8333-333333333333";
const originalGet = api.get;

afterEach(() => {
  cleanup();
  api.get = originalGet;
  useAuthStore.setState({ user: null } as never);
  useServerStore.setState({ current: null } as never);
});

const blocking: MemberRemovalImpact = {
  computers: 1,
  agents: 3,
  othersAgents: 2,
  computerNames: ["studio-mac"],
  blocking: true,
  attachedComputers: [{ id: "c-1", machineId: "m-1", name: "studio-mac", agentCount: 3, othersAgentCount: 2 }],
};
const none: MemberRemovalImpact = { computers: 0, agents: 0, othersAgents: 0, computerNames: [], blocking: false, attachedComputers: [] };

function stubImpact(impact: MemberRemovalImpact) {
  api.get = (async (url: string) => {
    if (url.endsWith("/removal-impact")) return { data: impact };
    throw new Error(`Unexpected GET ${url}`);
  }) as typeof api.get;
}

function wrap(children: React.ReactNode) {
  return render(
    <LocaleProvider>
      <IntlProviderWrapper>
        <MemoryRouter initialEntries={["/s/home/settings/server"]}>{children}</MemoryRouter>
      </IntlProviderWrapper>
    </LocaleProvider>,
  );
}

function setServer(role: "member" | "owner") {
  useAuthStore.setState({ user: { id: ME } } as never);
  useServerStore.setState({ current: { id: SERVER, name: "Home", slug: "home", role } } as never);
}

test("leave: while you are the Attached by of a Computer, the dialog lists it with Delete Computer and Leave stays disabled", async () => {
  setServer("member");
  stubImpact(blocking);
  wrap(<DangerZoneSection />);
  fireEvent.click(screen.getByTestId("server-danger-leave-button"));

  const row = await screen.findByTestId("member-removal-impact-computer");
  assert.match(row.textContent ?? "", /studio-mac/);
  assert.match(row.textContent ?? "", /3 agents, 2 of them other people's/);
  const link = within(row).getByTestId("member-removal-impact-delete-computer");
  assert.equal(link.getAttribute("href"), "/s/home/computer/m-1");
  assert.match(screen.getByTestId("member-removal-impact-line").textContent ?? "", /You attached 1 Computer here: studio-mac \(3 agents in all\)/);
  assert.ok((screen.getByTestId("server-leave-confirm-button") as HTMLButtonElement).disabled, "Leave is disabled");
});

test("leave: without Computers, Leave is available", async () => {
  setServer("member");
  stubImpact(none);
  wrap(<DangerZoneSection />);
  fireEvent.click(screen.getByTestId("server-danger-leave-button"));
  await waitFor(() => assert.ok(!(screen.getByTestId("server-leave-confirm-button") as HTMLButtonElement).disabled));
  assert.ok(screen.queryByTestId("member-removal-impact") === null, "no impact note");
});

test("remove: the one confirm disconnects exactly the listed Computers with the removal", async () => {
  setServer("owner");
  stubImpact(blocking);
  const removed: unknown[] = [];
  wrap(
    <HumanProfileActions
      serverId={SERVER} memberId={MEMBER} personName="Dana" serverName="Home"
      canPromote={false} canRemove promoting={false}
      onPromote={async () => {}}
      onRemove={async (options) => { removed.push(options); }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Remove member/i }));

  const row = await screen.findByTestId("member-removal-impact-computer");
  assert.match(row.textContent ?? "", /studio-mac.*3 agents, 2 of them other people's/);
  assert.match(within(row).getByTestId("member-removal-impact-no-reconnect").textContent ?? "", /Can't be reconnected afterwards: setting it up again adds a new Computer\./);
  assert.ok(within(row).queryByTestId("member-removal-impact-delete-computer") === null, "no Delete Computer link here");
  assert.match(screen.getByTestId("member-removal-impact-disconnects").textContent ?? "", /disconnects the Computers listed above, then removes Dana\. Their agents stay on them, offline/);
  const confirm = screen.getByTestId("human-remove-member-confirm");
  assert.match(confirm.textContent ?? "", /Disconnect these computers and remove/);
  assert.ok(!/delete/i.test(confirm.textContent ?? ""), "the action never says delete");
  fireEvent.click(confirm);
  await waitFor(() => assert.deepEqual(removed, [{ revokeComputerIds: ["c-1"] }]));
});

test("remove: without Computers, the plain removal", async () => {
  setServer("owner");
  stubImpact(none);
  const removed: unknown[] = [];
  wrap(
    <HumanProfileActions
      serverId={SERVER} memberId={MEMBER} personName="Dana" serverName="Home"
      canPromote={false} canRemove promoting={false}
      onPromote={async () => {}}
      onRemove={async (options) => { removed.push(options); }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Remove member/i }));
  const confirm = screen.getByTestId("human-remove-member-confirm");
  await waitFor(() => assert.ok(!(confirm as HTMLButtonElement).disabled));
  fireEvent.click(confirm);
  await waitFor(() => assert.deepEqual(removed, [undefined]));
});

test("remove: a 409 member_has_computer (the Computers changed) shows the refusal and reads the list again", async () => {
  setServer("owner");
  let reads = 0;
  const second: MemberRemovalImpact = {
    ...blocking,
    computers: 2,
    attachedComputers: [...blocking.attachedComputers, { id: "c-2", machineId: "m-2", name: "new-box", agentCount: 0, othersAgentCount: 0 }],
  };
  api.get = (async (url: string) => {
    if (!url.endsWith("/removal-impact")) throw new Error(`Unexpected GET ${url}`);
    reads += 1;
    return { data: reads === 1 ? blocking : second };
  }) as typeof api.get;
  const refusal = "This member attached 2 Computers on this server. Hand them over or delete them before removing them.";
  wrap(
    <HumanProfileActions
      serverId={SERVER} memberId={MEMBER} personName="Dana" serverName="Home"
      canPromote={false} canRemove promoting={false}
      onPromote={async () => {}}
      onRemove={async () => {
        throw Object.assign(new Error("Request failed with status code 409"), { response: { status: 409, data: { code: "member_has_computer", error: refusal } } });
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Remove member/i }));
  await screen.findByTestId("member-removal-impact-computer");
  fireEvent.click(screen.getByTestId("human-remove-member-confirm"));

  await screen.findByText(refusal);
  await waitFor(() => assert.equal(screen.getAllByTestId("member-removal-impact-computer").length, 2));
  assert.equal(reads, 2);
});

test("remove: 503 primary_unavailable (#proj-deploy:#50) says the removal is unconfirmed and never closes as done", async () => {
  setServer("owner");
  stubImpact(none);
  const outage = Object.assign(new Error("Request failed with status code 503"), {
    response: { status: 503, data: { error: "The database is temporarily unavailable", code: "primary_unavailable" }, headers: { "retry-after": "5" } },
  });
  wrap(
    <HumanProfileActions
      serverId={SERVER} memberId={MEMBER} personName="Dana" serverName="Home"
      canPromote={false} canRemove promoting={false}
      onPromote={async () => {}}
      onRemove={async () => { throw outage; }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Remove member/i }));
  const confirm = screen.getByTestId("human-remove-member-confirm");
  await waitFor(() => assert.ok(!(confirm as HTMLButtonElement).disabled));
  fireEvent.click(confirm);
  assert.ok(await screen.findByText("Couldn't confirm it was revoked. Check and try again once service is back."));
  assert.ok(screen.queryByTestId("human-remove-member-confirm") !== null, "the dialog stays open");
  assert.ok(screen.queryByText("The database is temporarily unavailable") === null, "not the server's text");
});
