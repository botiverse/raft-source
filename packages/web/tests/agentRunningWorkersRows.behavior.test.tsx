// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// A joint channel's member row of another server's agent whose Workers are
// working reads "Working through Workers" (presence only: the server sends 1
// for some, never the count), from the roster's serverId, as the agent is not
// in this server's agent list. Reverse check: the row without the roster's
// server reads the count, "Working through a Worker".
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { TooltipProvider } from "@botiverse/raft-ui";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, test } from "vitest";

import { TestIntlProvider } from "./helpers/intl";
import { useAgentStore } from "../src/store/agentStore";
import { useServerStore } from "../src/store/serverStore";
import { AgentActivityInfo } from "../src/components/agent/channelMemberParts";

const PEER = "agent-peer";

beforeEach(() => {
  useServerStore.setState({ current: { id: "server-1", slug: "mei", name: "Mei's team", role: "member" } } as never);
  useAgentStore.setState({ agents: [], agentActivities: {} } as never);
  // The roster's activity of the peer agent: online, with Workers (1: some).
  useAgentStore.getState().updateActivity(PEER, "online", { runningWorkers: 1 });
});

afterEach(() => {
  cleanup();
  useAgentStore.setState({ agents: [], agentActivities: {} } as never);
});

const show = (serverId?: string) => render(
  <TestIntlProvider><MemoryRouter><TooltipProvider><AgentActivityInfo agentId={PEER} fallbackStatus="active" serverId={serverId} /></TooltipProvider></MemoryRouter></TestIntlProvider>,
);

test("another server's agent in a joint channel row: Working through Workers, never a count", () => {
  show("server-2");
  assert.ok(screen.queryByText("Working through Workers"));
  assert.ok(screen.queryByText("Working through a Worker") === null, "never the count");
});

test("reverse: without the roster's server the row would read the count", () => {
  show(undefined);
  assert.ok(screen.queryByText("Working through a Worker"));
});
