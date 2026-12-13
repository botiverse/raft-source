import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { IM_BRIDGE_PROVIDER_USER_CAPABILITIES } from "@botiverse/raft-shared";
import type {
  FeishuBridgeOutboundNotesResponse,
  FeishuBridgeProvisioningResponse,
  ImBridgeLink,
  ImBridgeProviderEntry,
  ImBridgesOverviewResponse,
} from "@botiverse/raft-shared";
import fixtureData from "../../visual-testing/shared/fixtureData.json";
import { ChineseIntl } from "./ChineseIntl";
import { FeishuBridgeCard } from "../src/components/settings/FeishuBridgeCard";
import type { FeishuBridgeProvisioningClient } from "../src/components/settings/feishuBridgeProvisioningApi";
import { ImBridgeConnectionPage } from "../src/features/settings/im-bridges/ImBridgeConnectionPage";
import type { ImBridgeShownChange } from "../src/features/settings/im-bridges/ImBridgeConnectionPage";
import { ImBridgeProviderChooser } from "../src/features/settings/im-bridges/ImBridgeProviderChooser";
import { ImBridgesOverviewPage } from "../src/features/settings/im-bridges/ImBridgesOverviewPage";
import type { ImBridgesClient } from "../src/features/settings/im-bridges/imBridgesApi";
import type { Channel } from "../src/store/channelStore";
import { useChannelStore } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";

// Settings › IM bridges as one feature (design v3 §1, §2; task #botiverse-raft-IM-bridge:#87): the page of
// connections and linked channels for an owner or admin and for a member, a provider that can't be read, the empty
// page, the page while it reads, the Connect an IM chooser, and a Feishu connection's page (the Feishu card, the
// "Read all messages in associated group chat" statement, What syncs). The `-feishu-off` cases are production today:
// Feishu's flag off, Slack's on (Slack alone, no chooser).
// A fixed client answers; nothing is sent. React only, no parity gate.

export const IM_BRIDGES_SETTINGS_CASE_IDS = [
  "components.settings.im-bridges.overview",
  "components.settings.im-bridges.overview.dark",
  "components.settings.im-bridges.overview-member",
  "components.settings.im-bridges.overview-read-error",
  "components.settings.im-bridges.overview-empty",
  // The first read still out, past the 1 second wait: the Connections heading and its placeholder rows (#proj-raft-ui:#360).
  "components.settings.im-bridges.overview-loading",
  "components.settings.im-bridges.chooser",
  "components.settings.im-bridges.connection-feishu",
  "components.settings.im-bridges.connection-feishu.dark",
  // PR 5: the connection's problems as one Status block (v3 §2.1).
  "components.settings.im-bridges.connection-feishu-status",
  // Feishu's flag off (production): Slack connected, and nothing connected yet.
  "components.settings.im-bridges.overview-feishu-off",
  "components.settings.im-bridges.overview-empty-feishu-off",
] as const;
type CaseId = (typeof IM_BRIDGES_SETTINGS_CASE_IDS)[number];

const createdAt = fixtureData.times.entityCreatedAtIso;
const serverId = fixtureData.server.id;
const uuid = (n: number) => `0000000${n}-0000-4000-8000-0000000000aa`;
const ADMIN = uuid(9);

const CHANNELS: Channel[] = [
  ["design", uuid(1)], ["ops", uuid(2)], ["partners", uuid(3)], ["launch", uuid(4)], ["support", uuid(5)], ["eng", uuid(6)], ["sales", uuid(7)],
].map(([name, id]) => ({ id, serverId, name, description: null, type: "channel", createdAt, joined: true } as Channel));

function provider(id: "slack" | "feishu", overrides: Partial<ImBridgeProviderEntry> = {}): ImBridgeProviderEntry {
  return {
    id,
    displayName: id === "slack" ? "Slack" : "Feishu",
    enabled: true,
    canManage: true,
    capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES[id],
    connection: null,
    error: null,
    ...overrides,
  };
}

// The connection the Feishu card shows and the overview describes (the page matches them).
const FEISHU_REGISTRATION = "5b0c7a52-9a35-4d55-8d3e-3f3f6e0c1a01";
const SLACK_CONNECTED = provider("slack", {
  connection: { state: "connected", accountName: "Acme Inc", health: { state: "healthy", reason: "healthy" }, linkCount: 3 },
});
const FEISHU_CONNECTED = provider("feishu", {
  connection: {
    state: "needs_attention",
    accountName: "Acme Tech",
    health: { state: "degraded", reason: "permission_missing" },
    linkCount: 4,
    groupMsgStatement: { byUserId: ADMIN, at: "2026-11-28T08:00:00.000Z" },
    registrationId: FEISHU_REGISTRATION,
    connectionEpoch: 1,
  },
});

let binding = 0;
function link(channel: number, providerId: "slack" | "feishu", name: string | null, status: ImBridgeLink["status"], reason: string | null = null): ImBridgeLink {
  binding += 1;
  return {
    provider: providerId,
    raftChannelId: uuid(channel),
    remoteConversation: { id: `remote-${channel}`, name },
    status,
    reason,
    bindingId: `0000000${binding}-0000-4000-8000-0000000000bb`,
    bindingEpoch: 2,
  };
}

const LINKS: ImBridgeLink[] = [
  link(1, "feishu", "Design group", "syncing"),
  link(2, "feishu", "Ops group", "pending", "provisioning_preflight_pending"),
  link(3, "feishu", "Partners", "paused", "provider_bot_removed"),
  link(4, "slack", "launch-team", "syncing"),
  link(5, "slack", "support-old", "paused", "provider_channel_archived"),
  link(6, "feishu", "Engineering", "stuck"),
  link(7, "slack", "sales", "paused", "manager_paused"),
];

const OVERVIEW: Record<Exclude<CaseId, "components.settings.im-bridges.chooser" | "components.settings.im-bridges.overview-loading">, ImBridgesOverviewResponse> = {
  "components.settings.im-bridges.overview": { providers: [SLACK_CONNECTED, FEISHU_CONNECTED], links: LINKS },
  "components.settings.im-bridges.overview.dark": { providers: [SLACK_CONNECTED, FEISHU_CONNECTED], links: LINKS },
  "components.settings.im-bridges.overview-member": {
    providers: [
      { ...SLACK_CONNECTED, canManage: false },
      { ...FEISHU_CONNECTED, canManage: false, connection: { ...FEISHU_CONNECTED.connection!, state: "connected", health: { state: "healthy", reason: "healthy" } } },
    ],
    // A member never reads a Feishu group's name.
    links: LINKS.map((entry) => (entry.provider === "feishu" ? { ...entry, remoteConversation: { ...entry.remoteConversation, name: null } } : entry)),
  },
  "components.settings.im-bridges.overview-read-error": {
    providers: [SLACK_CONNECTED, provider("feishu", { error: "unavailable" })],
    links: LINKS.filter((entry) => entry.provider === "slack"),
  },
  "components.settings.im-bridges.overview-empty": { providers: [provider("slack"), provider("feishu")], links: [] },
  "components.settings.im-bridges.connection-feishu": {
    providers: [SLACK_CONNECTED, provider("feishu", {
      connection: {
        state: "connected",
        accountName: "Acme Tech",
        health: { state: "healthy", reason: "healthy" },
        linkCount: 2,
        groupMsgStatement: null,
        registrationId: FEISHU_REGISTRATION,
        connectionEpoch: 1,
      },
    })],
    links: [],
  },
  "components.settings.im-bridges.connection-feishu.dark": { providers: [SLACK_CONNECTED, FEISHU_CONNECTED], links: [] },
  "components.settings.im-bridges.connection-feishu-status": { providers: [SLACK_CONNECTED, FEISHU_CONNECTED], links: [] },
  "components.settings.im-bridges.overview-feishu-off": {
    providers: [SLACK_CONNECTED, provider("feishu", { enabled: false })],
    links: LINKS.filter((entry) => entry.provider === "slack"),
  },
  "components.settings.im-bridges.overview-empty-feishu-off": { providers: [provider("slack"), provider("feishu", { enabled: false })], links: [] },
};

function fixedClient(overview: ImBridgesOverviewResponse | null): ImBridgesClient {
  const never = () => new Promise<never>(() => {});
  return {
    // null: the read never answers (the loading case).
    overview: overview ? async () => overview : never,
    channelState: never,
    conversations: never,
    link: never,
    unlink: never,
    pause: never,
    resume: never,
    stateFeishuGroupMsgApproval: never,
  };
}

const UPDATED = "2026-12-02T03:00:00.000Z";
const FEISHU_STATE: FeishuBridgeProvisioningResponse = {
  protocolVersion: 1,
  viewer: "manager",
  connection: {
    registrationId: FEISHU_REGISTRATION,
    appId: "cli_a5f1c2d3e4b5",
    tenantName: "Acme Tech",
    installState: "active",
    connectionEpoch: 1,
    callbackUrl: "https://api-aws-staging.botiverse.dev/api/im-bridges/feishu/events/3f2c9a1e-7b5d-4e8a-9c0f-1d2e3f4a5b6c",
    callbackVerifiedAt: UPDATED,
    credentials: [
      { purpose: "feishu_app_secret", set: true, updatedAt: UPDATED, awaitingVerification: false },
      { purpose: "feishu_encrypt_key", set: true, updatedAt: UPDATED, awaitingVerification: false },
      { purpose: "feishu_verification_token", set: true, updatedAt: UPDATED, awaitingVerification: false },
    ],
  },
  pairs: [],
  outboundReady: true,
};

/** The status case's app lacks two permissions and gave up on files lately. */
const PROBLEMS: FeishuBridgeOutboundNotesResponse = {
  missingScopes: ["im:resource", "im:chat:readonly"],
  unsentFiles: [{ deliveryId: "00000001-0000-4000-8000-0000000000dd", raftChannelId: uuid(1), files: 3, since: UPDATED }],
};
const NO_PROBLEMS: FeishuBridgeOutboundNotesResponse = { missingScopes: [], unsentFiles: [] };

function fixedFeishuClient(notes: FeishuBridgeOutboundNotesResponse = NO_PROBLEMS): FeishuBridgeProvisioningClient {
  const never = () => new Promise<never>(() => {});
  return {
    load: async () => FEISHU_STATE,
    connect: never,
    replaceCredentials: never,
    disconnect: never,
    listChats: async () => ({ chats: [] }),
    outboundNotes: async () => notes,
    pair: never,
    changePair: never,
    preflight: never,
    enable: never,
    listDeliveries: async () => ({ deliveries: [], nextAfter: null }),
    decideDelivery: never,
  };
}

const CHOOSER_PROVIDERS = [SLACK_CONNECTED, provider("feishu")];
const continueNowhere = async () => true;
const closeNowhere = () => {};
const EMPTY_CHANNELS: Channel[] = [];

const CHINESE: ReadonlySet<CaseId> = new Set([
  "components.settings.im-bridges.overview.dark",
  "components.settings.im-bridges.overview-member",
  "components.settings.im-bridges.connection-feishu.dark",
]);

export function ImBridgesSettingsCase({ caseId }: { caseId: CaseId }) {
  useMemo(() => {
    useChannelStore.setState({ channels: CHANNELS } as never);
    useServerStore.setState({ members: [{ userId: ADMIN, name: "mia", displayName: "Mia", role: "admin" }] } as never);
  }, []);
  const feishuClient = useMemo(() => fixedFeishuClient(caseId === "components.settings.im-bridges.connection-feishu-status" ? PROBLEMS : NO_PROBLEMS), [caseId]);
  const client = useMemo(() => fixedClient(
    caseId === "components.settings.im-bridges.chooser"
      ? OVERVIEW["components.settings.im-bridges.overview"]
      : caseId === "components.settings.im-bridges.overview-loading" ? null : OVERVIEW[caseId],
  ), [caseId]);
  const feishuSection = useCallback(
    (onShownChange: ImBridgeShownChange) => <FeishuBridgeCard canManage client={feishuClient} channels={EMPTY_CHANNELS} onShownChange={onShownChange} />,
    [feishuClient],
  );
  let scene: ReactNode;
  if (caseId === "components.settings.im-bridges.chooser") {
    scene = (
      <ImBridgeProviderChooser
        providers={CHOOSER_PROVIDERS}
        onContinue={continueNowhere}
        onClose={closeNowhere}
      />
    );
  } else if (caseId.startsWith("components.settings.im-bridges.connection-feishu")) {
    scene = (
      <ImBridgeConnectionPage
        provider="feishu"
        client={client}
        connectionSection={feishuSection}
      />
    );
  } else {
    scene = (
      <ImBridgesOverviewPage
        client={client}
        serverSlug={fixtureData.server.slug}
        oauthReturnError={null}
        onConnectSlack={continueNowhere}
      />
    );
  }
  return (
    <div data-visual-case={caseId} className="bg-layer-canvas p-4">
      <div data-shot="scene" className="w-[720px]">
        {CHINESE.has(caseId) ? <ChineseIntl>{scene}</ChineseIntl> : scene}
      </div>
    </div>
  );
}
