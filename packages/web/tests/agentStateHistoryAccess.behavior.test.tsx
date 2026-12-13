import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { AgentStateReadLogEntry, ServerRole } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AgentStateReadsSection } from "../src/features/settings/administration/AgentStateReadsSection";
import type { Agent } from "../src/store/agentStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// Agent state reads on the web (#wg-rbac:#144): an agent reads other agents'
// states by its own server role, so there are no grants to manage; Settings ›
// Administration shows owners and admins the server's read log, read-only,
// and nobody else calls the route. The fake server answers as
// routes/agentStateHistory.ts does: Guests 403.

const SERVER = "server-1";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);
const originalDelete = api.delete.bind(api);

const agent = (id: string, creatorId: string): Agent => ({
  id, name: id, displayName: id[0]!.toUpperCase() + id.slice(1), avatarUrl: null, serverId: SERVER,
  creatorType: "user", creatorId, deletedAt: null, status: "active",
} as unknown as Agent);
const AGENTS = [agent("kirby", "lee"), agent("warden", "rae")];
const READS: AgentStateReadLogEntry[] = [{
  id: "read-1", reader: { id: "warden", name: "warden" }, target: { id: "kirby", name: "kirby" },
  from: "2026-12-02T09:00:00.000Z", to: "2026-12-03T09:00:00.000Z", eventCount: 4, readAt: "2026-12-03T09:00:00.000Z",
}];

let requests: string[] = [];

function serve(role: ServerRole, userId: string, options: { forbidden?: boolean } = {}) {
  requests = [];
  const forbidden = () => Promise.reject({ response: { status: 403, data: { code: "state_history_forbidden" } } });
  api.get = (async (url: string, config?: { params?: Record<string, string | number> }) => {
    const agentId = config?.params?.agentId as string | undefined;
    requests.push(agentId ? `${url}?agentId=${agentId}` : url);
    if (role === "guest" || options.forbidden) return forbidden();
    if (url.endsWith("/agent-state-history/reads")) return { data: { reads: READS, nextBefore: null } };
    throw new Error(`unexpected GET ${url}`);
  }) as typeof api.get;
  const refuseWrite = (async (url: string) => { throw new Error(`unexpected write ${url}`); }) as never;
  api.post = refuseWrite;
  api.delete = refuseWrite;
  useServerStore.setState({ current: { id: SERVER, slug: "acme", name: "Acme", role } } as never);
  useAuthStore.setState({ user: { id: userId, name: userId, displayName: userId } } as never);
  useAgentStore.setState({ agents: AGENTS } as never);
}

function renderSection() {
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentStateReadsSection />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

/** Let every request answer and every state update land. */
async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  api.delete = originalDelete;
});

for (const role of ["owner", "admin"] as const) {
  test(`${role}: Administration's read log, read-only, reader → target`, async () => {
    serve(role, "olive");
    renderSection();
    await waitFor(() => assert.ok(screen.queryByTestId("agent-state-reads-section")));
    await settle();
    assert.ok(screen.getByTestId("state-history-reads"));
    assert.ok(screen.getByText("Warden → Kirby"));
    assert.equal(screen.queryAllByRole("button").length, 0, "the section offers no action");
    assert.deepEqual(requests, ["/servers/server-1/agent-state-history/reads"]);
  });
}

test("an admin who is no longer one (403): no section", async () => {
  serve("admin", "olive", { forbidden: true });
  renderSection();
  await waitFor(() => assert.equal(requests.length, 1));
  await settle();
  assert.ok(screen.queryByTestId("agent-state-reads-section") === null, "agent-state-reads-section must not render");
});

for (const role of ["member", "guest"] as const) {
  test(`a ${role}, even one who created an agent: no section and no request`, async () => {
    serve(role, "lee");
    renderSection();
    await settle();
    assert.ok(screen.queryByTestId("agent-state-reads-section") === null, "agent-state-reads-section must not render");
    assert.deepEqual(requests, []);
  });
}
