// The Slack adapter of the IM bridge registry (imBridgeProviderAdapters.ts): how the Slack settings page's own
// read becomes the overview's connection summary and names. The Feishu adapter runs end to end in
// routes/imBridges.api.test.ts.
import assert from "node:assert/strict";
import { test } from "vitest";

import {
  IM_BRIDGE_PROVIDER_USER_CAPABILITIES,
  imBridgeLinkReason,
  imBridgeLinkStatus,
  SLACK_BRIDGE_PROVISIONING_PROTOCOL_VERSION,
  type SlackBridgeRawHealth,
  type SlackBridgeSetupStage,
} from "@botiverse/raft-shared";

import type { SlackBridgeProvisioningControlPlane, SlackBridgeRouteDependencies } from "../routes/slackBridge";
import { createSlackImBridgeAdapter, ImBridgeProviderUnavailableError } from "./imBridgeProviderAdapters";
import { SlackBridgeEnableWaitError, slackBridgePreflightWaitReason } from "./slackBridgeProvisioningControlPlane";
import { ImBridgeError, providerVisibleLinks, type ImBridgeStoredLink, type ImBridgeViewer } from "./imBridgeProviderRegistry";

const VIEWER: ImBridgeViewer = {
  serverId: "6f1c1f43-7a4c-4d9a-9b55-5f1d3c1e0a01",
  requestingUserId: "6f1c1f43-7a4c-4d9a-9b55-5f1d3c1e0a02",
  now: new Date("2026-12-08T00:00:00Z"),
  role: "manager",
};

const ACTIVE_INSTALL: SlackBridgeRawHealth["install"] = {
  state: "active",
  epochs: { grant: "1", connection: "1", scope: "1", credential: "1" },
};

function deps(input: {
  stage: SlackBridgeSetupStage;
  rawHealth?: SlackBridgeRawHealth | null;
  needsSlackReauthorization?: boolean;
  calls?: Array<Parameters<SlackBridgeProvisioningControlPlane["load"]>[0]>;
}): SlackBridgeRouteDependencies {
  const unused = async (): Promise<never> => {
    throw new Error("not used");
  };
  const provisioning: SlackBridgeProvisioningControlPlane = {
    async load(authority) {
      input.calls?.push(authority);
      return {
        protocolVersion: SLACK_BRIDGE_PROVISIONING_PROTOCOL_VERSION,
        snapshot: {
          stage: input.stage,
          ...(input.needsSlackReauthorization ? { needsSlackReauthorization: true } : {}),
          workspaceName: input.stage === "connect" ? null : "Acme",
          raftChannels: [],
          slackChannels: [{ id: "C1", name: "raft-general" }],
          channelPairs: [],
          preflight: null,
          rawHealth: input.rawHealth === undefined ? null : input.rawHealth,
        },
        oauthAuthority: null,
      };
    },
    connect: unused,
    saveChannelPairs: unused,
    removeChannelPairs: unused,
    disconnect: unused,
    runPreflight: unused,
    enable: unused,
  };
  return {
    environment: "test",
    oauthRedirectUri: "https://slack-cell.raft.test/api/slack-bridge/oauth/callback",
    eventsRequestUrl: "https://slack-cell.raft.test/api/slack-bridge/events",
    appOrigin: "https://app.raft.test",
    isLaunchEnabled: async () => true,
    resolveOAuthCompletionRedirectPath: async () => null,
    leaseOAuthAppCredential: unused,
    captureAuthorizationCode: unused,
    exchangeOAuth: unused,
    secretResolver: { resolveSigningSecret: unused },
    payloadSealer: { sealNormalizedPayload: unused },
    provisioning,
  } as unknown as SlackBridgeRouteDependencies;
}

function rawHealth(overrides: Partial<SlackBridgeRawHealth> = {}): SlackBridgeRawHealth {
  return {
    install: ACTIVE_INSTALL,
    credential: { state: "active" },
    bindings: [{ id: "b1", state: "active", bindingEpoch: 1, stateReason: null, recoveryAction: "none" }],
    audiences: [{ bindingId: "b1", status: "matched" }],
    lastVerifiedAt: "2026-12-08T00:00:00.000Z",
    agentMentionSync: null,
    failingSurface: null,
    ...overrides,
  };
}

test("Slack: not connected, setting up, healthy, needing attention; the page's read with its delivery health; names from Slack", async () => {
  const calls: Array<Parameters<SlackBridgeProvisioningControlPlane["load"]>[0]> = [];
  assert.equal((await createSlackImBridgeAdapter(deps({ stage: "connect", calls })).summarize(VIEWER)).connection, null);
  assert.equal(calls[0]!.requestingUserId, VIEWER.requestingUserId);
  assert.equal(calls[0]!.includeDeliveryHealth, true);
  assert.equal(calls[0]!.includePairDeliveryHealth, true);

  assert.deepEqual((await createSlackImBridgeAdapter(deps({ stage: "oauth" })).summarize(VIEWER)).connection, {
    state: "setting_up", accountName: "Acme", health: { state: "unverified", reason: "oauth_pending" },
  });

  const healthy = await createSlackImBridgeAdapter(deps({ stage: "health", rawHealth: rawHealth() })).summarize(VIEWER);
  assert.deepEqual(healthy.connection, { state: "connected", accountName: "Acme", health: { state: "healthy", reason: "healthy" } });
  assert.equal(healthy.remoteNames.get("C1"), "raft-general");

  const reauth = await createSlackImBridgeAdapter(deps({
    stage: "health", rawHealth: rawHealth({ install: { ...ACTIVE_INSTALL!, state: "reauth_required" } }),
  })).summarize(VIEWER);
  assert.deepEqual(reauth.connection, { state: "needs_attention", accountName: "Acme", health: { state: "degraded", reason: "reauth_required" } });

  const revoked = await createSlackImBridgeAdapter(deps({ stage: "health", rawHealth: rawHealth({ credential: { state: "revoked" } }) })).summarize(VIEWER);
  assert.deepEqual(revoked.connection?.health, { state: "degraded", reason: "credential_revoked" });
  assert.equal(revoked.connection?.state, "needs_attention");

  const unverified = await createSlackImBridgeAdapter(deps({ stage: "channels", rawHealth: null, needsSlackReauthorization: true })).summarize(VIEWER);
  assert.deepEqual(unverified.connection, { state: "needs_attention", accountName: "Acme", health: { state: "unverified", reason: "verification_required" } });
});

test("Slack: a workspace back at `oauth` for a new authorization needs attention; the first authorization is setting up", async () => {
  const reauth = await createSlackImBridgeAdapter(deps({
    stage: "oauth", rawHealth: rawHealth({ install: { ...ACTIVE_INSTALL!, state: "reauth_required" } }),
  })).summarize(VIEWER);
  assert.deepEqual(reauth.connection, { state: "needs_attention", accountName: "Acme", health: { state: "degraded", reason: "reauth_required" } });
  const revoked = await createSlackImBridgeAdapter(deps({ stage: "oauth", rawHealth: rawHealth({ credential: { state: "revoked" } }) })).summarize(VIEWER);
  assert.deepEqual(revoked.connection?.health, { state: "degraded", reason: "credential_revoked" });
  for (const raw of [null, rawHealth({ install: null }), rawHealth({ install: { ...ACTIVE_INSTALL!, state: "pending" } })]) {
    const first = await createSlackImBridgeAdapter(deps({ stage: "oauth", rawHealth: raw })).summarize(VIEWER);
    assert.deepEqual(first.connection, { state: "setting_up", accountName: "Acme", health: { state: "unverified", reason: "oauth_pending" } });
  }
});

test("Slack: the links are the pairs Slack's own read returns (a private Slack channel without current evidence is not among them)", async () => {
  const base = deps({ stage: "health", rawHealth: rawHealth() });
  const load = base.provisioning!.load;
  const requested: Array<boolean | undefined> = [];
  const provisioning: SlackBridgeProvisioningControlPlane = {
    ...base.provisioning!,
    // Slack's load drops the pair of a private channel whose visibility it can't establish now (C_PRIVATE): only C1's is returned.
    async load(authority) {
      requested.push(authority.includePrivateAuthorizerHint);
      const loaded = await load(authority);
      return { ...loaded, snapshot: { ...loaded.snapshot, channelPairs: [{ raftChannelId: "raft-a", slackChannelId: "C1", bindingEpoch: 1 }] } };
    },
  };
  const summary = await createSlackImBridgeAdapter({ ...base, provisioning }).summarize(VIEWER);
  assert.deepEqual(summary.visibleLinks, [{ raftChannelId: "raft-a", providerConversationId: "C1", bindingEpoch: 1 }]);
  // The bindings behind them, from the same read (Slack's raw health lists the visible bindings).
  assert.deepEqual([...summary.visibleBindings], [["b1", { bindingEpoch: 1, state: "active" }]]);
  // Read as the settings page reads it, with the hint that a private channel's setup needs reauthorization.
  assert.deepEqual(requested, [true]);
});

test("a stored link is listed only as the provider's read saw it: the same binding, epoch and state (peng)", () => {
  const stored = (overrides: Partial<ImBridgeStoredLink>): ImBridgeStoredLink => ({
    provider: "slack", raftChannelId: "raft-a", providerConversationId: "C1", bindingId: "b1", bindingEpoch: 1, state: "active", stateReason: null,
    ...overrides,
  });
  const summary = {
    connection: null,
    visibleLinks: [{ raftChannelId: "raft-a", providerConversationId: "C1", bindingEpoch: 1 }],
    visibleBindings: new Map([["b1", { bindingEpoch: 1, state: "active" }]]),
    remoteNames: new Map<string, string>(),
  };
  assert.equal(providerVisibleLinks([stored({})], summary).length, 1);
  // A retired binding of the same pair (unlinked and relinked between the reads), a newer epoch, another state.
  assert.equal(providerVisibleLinks([stored({ bindingId: "b0" })], summary).length, 0);
  assert.equal(providerVisibleLinks([stored({ bindingEpoch: 2 })], summary).length, 0);
  assert.equal(providerVisibleLinks([stored({ state: "paused" })], summary).length, 0);
  assert.equal(providerVisibleLinks([stored({ raftChannelId: "raft-b" })], summary).length, 0);
});

test("a link Slack checked and that waits for its first enable is pending, not paused; a reason is cut to 160 characters", () => {
  assert.equal(imBridgeLinkStatus("paused", "provisioning_preflight_passed"), "pending");
  assert.equal(imBridgeLinkStatus("paused", "provisioning_preflight_pending"), "pending");
  assert.equal(imBridgeLinkStatus("paused", "manager_paused"), "paused");
  assert.equal(imBridgeLinkStatus("paused", "provider_reauthorized_review_required"), "paused");
  assert.equal(imBridgeLinkReason("x".repeat(400))!.length, 160);
  // A flag-gated direction is off by default: a server whose flag read fails never claims it.
  assert.deepEqual(IM_BRIDGE_PROVIDER_USER_CAPABILITIES.feishu.files, { toIm: true, fromIm: false });
});

test("Slack: not configured here is unavailable (the overview marks the provider), and its flag reads off", async () => {
  const adapter = createSlackImBridgeAdapter(undefined);
  await assert.rejects(adapter.summarize(VIEWER), ImBridgeProviderUnavailableError);
  assert.equal(await adapter.isEnabled({ serverId: VIEWER.serverId, now: VIEWER.now }), false);
});

test("Slack channel link: adds only this pair, preflight and enable name only its binding; a failed preflight waits; unlink names the epoch; no pause", async () => {
  const calls: string[] = [];
  let preflight: "passed" | "failed" = "failed";
  // What Slack's enable leaves: on, or still waiting (a grant check failed at that moment).
  let enableTurnsOn = true;
  let enabledNow = false;
  // Another request turns the pair on right after this one's preflight passed.
  let enabledElsewhere = false;
  const base = deps({ stage: "health", rawHealth: rawHealth() });
  const load = base.provisioning!.load;
  const response = async (authority: Parameters<SlackBridgeProvisioningControlPlane["load"]>[0]) => {
    const loaded = await load(authority);
    return {
      ...loaded,
      snapshot: {
        ...loaded.snapshot,
        raftChannels: [{ id: "raft-a", name: "a" }, { id: "raft-b", name: "b" }],
        slackChannels: [
          { id: "C1", name: "one", privacyClass: "public" as const, isMember: true },
          { id: "C2", name: "two", privacyClass: "public" as const, isMember: true },
          { id: "C3", name: "three", privacyClass: "private" as const, isMember: false },
        ],
        channelPairs: [{ raftChannelId: "raft-a", slackChannelId: "C1", bindingEpoch: 2 }],
        preflight: preflight === "passed"
          ? { state: "passed" as const, checks: (["oauth", "endpoint", "scope", "audience"] as const).map((id) => ({ id, state: "passed" as const })) }
          : { state: "failed" as const, checks: [{ id: "audience" as const, state: "failed" as const }] },
      },
    };
  };
  const provisioning: SlackBridgeProvisioningControlPlane = {
    ...base.provisioning!,
    load: response,
    async saveChannelPairs() {
      throw new Error("the workspace-wide save is not a channel's");
    },
    async addChannelPair(input) {
      calls.push(`add:${input.pair.raftChannelId}=${input.pair.slackChannelId}`);
      return { response: await response(input), binding: { id: "b-2", bindingEpoch: 1 } };
    },
    async runPreflight(input) {
      calls.push(`preflight:${input.binding?.bindingId}@${input.binding?.expectedBindingEpoch}`);
      // As the scoped control plane: its own pair's refusal is thrown with its reason.
      if (preflight === "failed") throw new SlackBridgeEnableWaitError("preflight_audience");
      if (enabledElsewhere) enabledNow = true;
      return response(input);
    },
    async enable(input) {
      calls.push(`enable:${input.binding?.bindingId}@${input.binding?.expectedBindingEpoch}`);
      enabledNow = enableTurnsOn;
      return response(input);
    },
    async removeChannelPairs() {
      throw new Error("the workspace-wide removal is not a channel's");
    },
    async removeChannelPair(input) {
      calls.push(`remove:${input.pair.expectedBindingId}:${input.pair.raftChannelId}=${input.pair.slackChannelId}@${input.pair.expectedBindingEpoch}`);
      return { response: await response(input), binding: { id: input.pair.expectedBindingId, bindingEpoch: input.pair.expectedBindingEpoch + 1 } };
    },
  };
  const ops = createSlackImBridgeAdapter({ ...base, provisioning }, {
    bindingState: async () => (enabledNow
      ? { state: "active", stateReason: null, bindingEpoch: 1 }
      : { state: "paused", stateReason: preflight === "passed" ? "provisioning_preflight_passed" : "provisioning_preflight_pending", bindingEpoch: 1 }),
  }).channelLinks!;
  const channel = { id: "raft-b", type: "channel", archived: false };
  const stored = {
    provider: "slack" as const, bindingId: "b-2", bindingEpoch: 1, raftChannelId: "raft-b", providerConversationId: "C2",
    state: "paused" as const, stateReason: "provisioning_preflight_pending",
  };

  assert.deepEqual(await ops.pair(VIEWER, channel, "C2"), { notices: [], binding: { id: "b-2", bindingEpoch: 1 } });
  assert.deepEqual(calls, ["add:raft-b=C2"]);
  assert.deepEqual(await ops.enable(VIEWER, stored), { notices: [], waitingReason: "preflight_audience" });
  assert.deepEqual(calls.slice(1), ["preflight:b-2@1"]);
  preflight = "passed";
  // Enable answered, but its grant check failed at that moment: the pair still waits (not "changed").
  enableTurnsOn = false;
  assert.deepEqual(await ops.enable(VIEWER, stored), { notices: [], waitingReason: "preflight_pending" });
  enableTurnsOn = true;
  assert.deepEqual(await ops.enable(VIEWER, stored), { notices: [], waitingReason: null, binding: { id: "b-2", bindingEpoch: 1 } });
  assert.deepEqual(calls.slice(2), ["preflight:b-2@1", "enable:b-2@1", "preflight:b-2@1", "enable:b-2@1"]);
  // Overlapping enables: the pair is already on after this preflight; answered as on, from its own row (peng).
  enabledNow = false;
  enabledElsewhere = true;
  assert.deepEqual(await ops.enable(VIEWER, stored), { notices: [], waitingReason: null, binding: { id: "b-2", bindingEpoch: 1 } });
  assert.deepEqual(calls.slice(6), ["preflight:b-2@1"]);
  enabledElsewhere = false;
  // Removed at the named epoch, which Slack's removal moves on by one: the audit names the epoch written.
  assert.deepEqual(await ops.unlink(VIEWER, stored), { notices: [], binding: { id: "b-2", bindingEpoch: 2 } });
  assert.equal(calls.at(-1), "remove:b-2:raft-b=C2@1");
  assert.equal(ops.pause, undefined);

  const options = await ops.listConversations(VIEWER, channel, [
    { ...stored, raftChannelId: "raft-a", providerConversationId: "C1", bindingId: "b-1" },
  ]);
  assert.deepEqual(options.map((option) => [option.id, option.available, option.unavailableReason]), [
    ["C1", false, "linked_elsewhere"],
    ["C2", true, null],
    ["C3", false, "not_member"],
  ]);
  assert.equal(ops.canLinkChannelType("joint"), true);
  assert.equal(ops.canLinkChannelType("dm"), false);
});

test("Slack channel link: not connected yet is refused as such", async () => {
  const ops = createSlackImBridgeAdapter(deps({ stage: "oauth" })).channelLinks!;
  await assert.rejects(ops.listConversations(VIEWER, { id: "raft-b", type: "channel", archived: false }, []), (error: unknown) =>
    error instanceof ImBridgeError && error.code === "provider_not_connected");
  // A deployment whose Slack control plane has no one-pair add has no channel-level Slack link.
  await assert.rejects(ops.pair(VIEWER, { id: "raft-b", type: "channel", archived: false }, "C2"), (error: unknown) =>
    error instanceof ImBridgeError && error.code === "provider_unavailable");
});

test("Slack back at OAuth with a workspace connected blocks linking until it is reauthorized; a first OAuth is only setting up", async () => {
  const reauth = await createSlackImBridgeAdapter(deps({
    stage: "oauth", rawHealth: rawHealth({ install: { ...ACTIVE_INSTALL!, state: "reauth_required" } }),
  })).summarize(VIEWER);
  assert.equal(reauth.connection?.state, "needs_attention");
  assert.equal(reauth.linkingBlockedReason, reauth.connection?.health.reason);
  const first = await createSlackImBridgeAdapter(deps({ stage: "oauth" })).summarize(VIEWER);
  assert.equal(first.connection?.state, "setting_up");
  assert.equal(first.linkingBlockedReason, null);
});

test("Slack's wait reasons for a channel's pair: a check Slack couldn't answer this time is retryable, a failed one names the check (peng, Kirby)", () => {
  const checks = (states: Partial<Record<"oauth" | "endpoint" | "scope" | "audience", "passed" | "failed" | "unverified">>) => ({
    checks: (["oauth", "endpoint", "scope", "audience"] as const).map((id) => ({ id, state: states[id] ?? "passed" as const })),
  });
  assert.equal(slackBridgePreflightWaitReason(checks({ oauth: "unverified" })), "authorization_unverified");
  assert.equal(slackBridgePreflightWaitReason(checks({ oauth: "failed" })), "preflight_oauth");
  assert.equal(slackBridgePreflightWaitReason(checks({ audience: "unverified" })), "membership_unverified");
  assert.equal(slackBridgePreflightWaitReason(checks({ audience: "failed", oauth: "unverified" })), "preflight_audience");
  assert.equal(slackBridgePreflightWaitReason(checks({ scope: "failed" })), "preflight_scope");
  assert.equal(slackBridgePreflightWaitReason(checks({})), "preflight_pending");
});
