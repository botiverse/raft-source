// Mention suggestion list agent presence (#proj-workspace:#446):
// 1. Unknown !== offline: an agent absent from useAgentStore renders no status
//    badge (no AvatarBadge, no fake offline dot).
// 2. Known agents render their real presence light; App bots render AppBadge
//    with no status dot; cross-server agents not in this server's store omit
//    the dot.
// 3. On standalone surfaces (outside MainLayout's socketBridge, e.g.
//    /artifacts/:id), opening an audience @ picker hydrates GET /agents once
//    within the 30s freshness window (retrying on failure; zero extra calls
//    while MainLayout's socket bridge is active or under the fake source).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, test } from "vitest";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { asChannelId } from "@botiverse/raft-shared";

import api from "../src/api/client";
import { MentionSuggestionList } from "../src/components/mention/MentionSuggestionList";
import { useMentionCandidates } from "../src/components/mention/useMentionCandidates";
import type { MentionSource } from "../src/components/mention/mentionAudience";
import type { MentionPicker, MentionSuggestionGroup } from "../src/components/mention/useMentionPicker";
import type { MentionCandidate } from "../src/components/message/mentionCandidates";
import {
  ensureStandaloneAgentPresence,
  isLiveAgentPresenceHostActive,
  registerLiveAgentPresenceHost,
} from "../src/store/agentPresenceSync";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { resetInFlightLoadersForTest, useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const originalAdapter = api.defaults.adapter;

function makeAgent(id: string, name: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name,
    displayName: name,
    avatarUrl: null,
    description: null,
    status: "active",
    model: "test-model",
    runtime: "claude",
    serverRole: "member",
    reasoningEffort: null,
    executionMode: "byoc",
    envVars: null,
    machineId: null,
    creatorType: "user",
    creatorId: "u-1",
    creator: null,
    createdAgents: [],
    deletedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeCandidate(id: string, name: string, overrides: Partial<MentionCandidate> = {}): MentionCandidate {
  return { id, type: "agent", name, displayName: name, avatarUrl: null, ...overrides };
}

function makePicker(candidates: MentionCandidate[]): MentionPicker {
  const groups: MentionSuggestionGroup[] = [
    { key: "agents", label: "Agents", ariaLabel: "Agents", items: candidates.map((candidate) => ({ candidate })) },
  ];
  return {
    show: true,
    visible: true,
    query: "",
    index: 0,
    startPos: 0,
    popupRef: { current: null },
    detect: () => false,
    dismiss: () => {},
    buildInsert: () => null,
    handleKeyDown: () => false,
    groups,
    flat: candidates,
    listbox: null,
  } as unknown as MentionPicker;
}

const NOOP = () => {};
const OPTION_TEST_ID = (candidate: MentionCandidate) => `option-${candidate.id}`;

function renderList(candidates: MentionCandidate[]) {
  return render(
    <TestIntlProvider>
      <MentionSuggestionList
        picker={makePicker(candidates)}
        onSelect={NOOP}
        testId="mention-list"
        optionTestId={OPTION_TEST_ID}
      />
    </TestIntlProvider>,
  );
}

function badgeShellIn(optionId: string): Element | null {
  return screen.getByTestId(`option-${optionId}`).querySelector("[data-mention-avatar-badge-shell='true']");
}

function avatarBadgeIn(optionId: string): Element | null {
  return screen.getByTestId(`option-${optionId}`).querySelector("[data-slot='avatar-badge']");
}

beforeEach(() => {
  resetInFlightLoadersForTest();
  useAgentStore.setState({
    agents: [],
    externalSeenAt: {},
    agentActivities: {},
    agentActivityTraceJoins: {},
    agentActivityObservedAt: {},
    agentActivityVersions: {},
    agentActivitySeq: {},
    agentActivityLaunchId: {},
    loading: true,
  });
  useServerStore.setState({
    current: { id: "srv-1", slug: "raft", name: "Raft" } as Server,
    serverEpoch: 1,
  });
});

afterEach(() => {
  cleanup();
  api.defaults.adapter = originalAdapter;
  resetInFlightLoadersForTest();
});

test("unknown agents render no status badge (neither dot nor empty AvatarBadge shell)", () => {
  renderList([makeCandidate("a-sage", "Sage"), makeCandidate("a-samuel", "Samuel")]);

  assert.ok(badgeShellIn("a-sage") === null);
  assert.ok(avatarBadgeIn("a-sage") === null);
  assert.ok(badgeShellIn("a-samuel") === null);
  assert.ok(avatarBadgeIn("a-samuel") === null);
});

test("known local agents show real status dots, App bots show AppBadge with no dot, and cross-server unknown agents omit the dot", () => {
  useAgentStore.setState({
    agents: [
      makeAgent("a-online", "Sage", { status: "active" }),
      makeAgent("a-busy", "Samuel", { status: "active" }),
      makeAgent("a-offline", "Hasaki", { status: "stopped" }),
      makeAgent("a-bot", "Stamp", {
        status: "active",
        managedByAppInstallId: "install-1",
        managedByApp: { clientId: "c1", name: "Stamp", logoUrl: null, description: null, botStatusText: null },
      }),
    ],
    agentActivities: {
      "a-online": { activity: "online", activityDetail: "", detailKind: "none" },
      "a-busy": { activity: "working", activityDetail: "Building", detailKind: "none" },
      "a-offline": { activity: "offline", activityDetail: "", detailKind: "stopped" },
    },
    loading: false,
  });

  renderList([
    makeCandidate("a-online", "Sage"),
    makeCandidate("a-busy", "Samuel"),
    makeCandidate("a-offline", "Hasaki"),
    makeCandidate("a-bot", "Stamp"),
    makeCandidate("a-remote", "RemoteBot", {
      origin: { external: true, servers: [{ id: "srv-2", name: "Partner", slug: "partner", avatarUrl: null }] },
    }),
  ]);

  assert.equal(badgeShellIn("a-online")?.getAttribute("data-presence"), "online");
  assert.equal(badgeShellIn("a-busy")?.getAttribute("data-presence"), "busy");
  assert.equal(badgeShellIn("a-offline")?.getAttribute("data-presence"), "offline");

  // App bot: no status badge, shows App badge.
  assert.ok(badgeShellIn("a-bot") === null);
  assert.ok(avatarBadgeIn("a-bot") === null);

  // Cross-server agent absent from store: no status badge (never fake offline).
  assert.ok(badgeShellIn("a-remote") === null);
  assert.ok(avatarBadgeIn("a-remote") === null);
});

test("standalone audience @ picker hydrates GET /agents once within 30s and skips when MainLayout socket bridge is active", async () => {
  const getAgentCalls: string[] = [];
  api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    const url = config.url ?? "";
    if ((config.method ?? "get").toUpperCase() === "GET" && url === "/agents") {
      getAgentCalls.push(url);
      return {
        status: 200,
        statusText: "200",
        data: [
          { ...makeAgent("a-sage", "Sage", { status: "active" }), activity: "online", activityKind: "online" },
        ],
        headers: {},
        config,
        request: {},
      };
    }
    return {
      status: 200,
      statusText: "200",
      data: {
        candidates: [{ type: "agent", id: "a-sage", name: "Sage", displayName: "Sage", avatarUrl: null, guest: false }],
        capped: false,
      },
      headers: {},
      config,
      request: {},
    };
  }) as AxiosAdapter;

  const source: MentionSource = { audience: { kind: "conversation", channelId: asChannelId("c-1") } };
  function Probe({ open }: { open: boolean }) {
    const candidates = useMentionCandidates(source, { open, query: "" });
    return (
      <MentionSuggestionList
        picker={makePicker(candidates)}
        onSelect={NOOP}
        testId="probe-list"
        optionTestId={OPTION_TEST_ID}
      />
    );
  }

  const view = render(
    <TestIntlProvider>
      <Probe open={true} />
    </TestIntlProvider>,
  );

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  assert.equal(getAgentCalls.length, 1);
  assert.equal(badgeShellIn("a-sage")?.getAttribute("data-presence"), "online");

  // Re-opening within 30s freshness window does not fire another GET /agents.
  view.rerender(<TestIntlProvider><Probe open={false} /></TestIntlProvider>);
  view.rerender(<TestIntlProvider><Probe open={true} /></TestIntlProvider>);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.equal(getAgentCalls.length, 1);

  // While MainLayout's live presence host is active, standalone hydration is a no-op even on a new server epoch.
  useServerStore.setState({ serverEpoch: 2 });
  const release = registerLiveAgentPresenceHost();
  try {
    assert.equal(isLiveAgentPresenceHostActive(), true);
    assert.equal(ensureStandaloneAgentPresence(), false);
    assert.equal(getAgentCalls.length, 1);
  } finally {
    release();
  }
  assert.equal(isLiveAgentPresenceHostActive(), false);
});

test("failed standalone GET /agents keeps agents dotless and retries on next open", async () => {
  let attempts = 0;
  api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
    if ((config.method ?? "get").toUpperCase() === "GET" && config.url === "/agents") {
      attempts += 1;
      if (attempts === 1) throw new Error("network down");
      return {
        status: 200,
        statusText: "200",
        data: [{ ...makeAgent("a-sage", "Sage", { status: "active" }), activity: "online", activityKind: "online" }],
        headers: {},
        config,
        request: {},
      };
    }
    return { status: 200, statusText: "200", data: {}, headers: {}, config, request: {} };
  }) as AxiosAdapter;

  renderList([makeCandidate("a-sage", "Sage")]);

  assert.equal(ensureStandaloneAgentPresence(), true);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.equal(attempts, 1);
  // Still dotless after failed fetch — never fake offline.
  assert.ok(badgeShellIn("a-sage") === null);
  assert.ok(avatarBadgeIn("a-sage") === null);

  // Next open retries because failed load was not marked fresh.
  assert.equal(ensureStandaloneAgentPresence(), true);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.equal(attempts, 2);
  assert.equal(badgeShellIn("a-sage")?.getAttribute("data-presence"), "online");
});
