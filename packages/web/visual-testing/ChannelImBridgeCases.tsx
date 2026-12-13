import { ListRowGroup } from "@botiverse/raft-ui";
import { IM_BRIDGE_PROVIDER_USER_CAPABILITIES } from "@botiverse/raft-shared";
import type { ImBridgeChannelProvider, ImBridgeChannelStateResponse, ImBridgeLink } from "@botiverse/raft-shared";
import { ChineseIntl } from "./ChineseIntl";
import { ChannelImBridgeRow } from "../src/features/settings/im-bridges/ChannelImBridgeRow";
import { ImBridgeLinkDialog } from "../src/features/settings/im-bridges/ImBridgeLinkDialog";
import type { ImBridgesClient } from "../src/features/settings/im-bridges/imBridgesApi";

// Channel settings' generic "IM bridge" row and its connect / change dialog (design v3 §4; task
// #botiverse-raft-IM-bridge:#87): the row in each state for an owner or admin and for a member, and the dialog
// connecting to Feishu, choosing between two IMs, a connection that must be fixed first, and Change with its Actions.
// The `-feishu-off` cases are production today: Feishu's flag off, Slack's on (Slack alone, no choice of IM).
// A fixed client answers; nothing is sent. React only, no parity gate.

export const CHANNEL_IM_BRIDGE_CASE_IDS = [
  "components.settings.im-bridges.channel-rows",
  "components.settings.im-bridges.channel-rows.dark",
  "components.settings.im-bridges.link-dialog-feishu",
  "components.settings.im-bridges.link-dialog-providers.dark",
  "components.settings.im-bridges.link-dialog-attention",
  "components.settings.im-bridges.link-dialog-change",
  "components.settings.im-bridges.channel-rows-feishu-off",
  "components.settings.im-bridges.link-dialog-feishu-off",
] as const;
type CaseId = (typeof CHANNEL_IM_BRIDGE_CASE_IDS)[number];

const uuid = (n: number) => `0000000${n}-0000-4000-8000-0000000000cc`;

function provider(id: "slack" | "feishu", overrides: Partial<ImBridgeChannelProvider> = {}): ImBridgeChannelProvider {
  return {
    id,
    displayName: id === "slack" ? "Slack" : "Feishu",
    usable: true,
    unusableReason: null,
    attentionReason: null,
    accountName: id === "slack" ? "Acme Inc" : "Acme Tech",
    conversationsPath: `/api/channels/${uuid(1)}/im-bridge/conversations?provider=${id}`,
    capabilities: IM_BRIDGE_PROVIDER_USER_CAPABILITIES[id],
    ...overrides,
  };
}
const NOT_CONNECTED = { usable: false, unusableReason: "not_connected" as const, accountName: null, conversationsPath: null };
const DISABLED = { usable: false, unusableReason: "disabled" as const, accountName: null, conversationsPath: null };

function link(providerId: "slack" | "feishu", name: string | null, status: ImBridgeLink["status"], reason: string | null = null): ImBridgeLink {
  return {
    provider: providerId,
    raftChannelId: uuid(1),
    // The fixed lists' ids, so the dialog shows the current one chosen.
    remoteConversation: { id: name === "Design group" ? "oc_design" : name === "launch-team" ? "C2" : `remote-${providerId}`, name },
    status,
    reason,
    bindingId: uuid(5),
    bindingEpoch: 2,
  };
}

const CONVERSATIONS = {
  feishu: [
    { id: "oc_design", name: "Design group", available: true, unavailableReason: null, current: false },
    { id: "oc_ops", name: "Ops group", available: true, unavailableReason: null, current: false },
    { id: "oc_sales", name: "Sales", available: false, unavailableReason: "linked_elsewhere", current: false },
    { id: "oc_partner", name: "Partner chat", available: false, unavailableReason: "external", current: false },
  ],
  slack: [
    { id: "C1", name: "raft-design", available: true, unavailableReason: null, current: false },
    { id: "C2", name: "launch-team", available: true, unavailableReason: null, current: false },
    { id: "C3", name: "alerts", available: false, unavailableReason: "not_member", current: false },
    { id: "C4", name: "ops", available: false, unavailableReason: "linked_elsewhere", current: false },
  ],
};

function fixedClient(state: ImBridgeChannelStateResponse): ImBridgesClient {
  const never = () => new Promise<never>(() => {});
  return {
    overview: never,
    channelState: async () => state,
    conversations: async (_channelId, id) => ({ provider: id, conversations: CONVERSATIONS[id] }),
    link: never,
    unlink: never,
    pause: never,
    resume: never,
    stateFeishuGroupMsgApproval: never,
  };
}

const state = (canManage: boolean, current: ImBridgeLink | null, providers: ImBridgeChannelProvider[]): ImBridgeChannelStateResponse => ({
  channelId: uuid(1),
  canManage,
  link: current,
  providers,
});

/** One row per state (v3 4.1): each its own channel, as channel settings would show it. */
const ROWS: Array<{ key: string; label: string; client: ImBridgesClient; manager: boolean }> = [
  { key: "syncing", label: "#design", manager: true, client: fixedClient(state(true, link("feishu", "Design group", "syncing"), [provider("feishu")])) },
  { key: "pending", label: "#ops", manager: true, client: fixedClient(state(true, link("feishu", "Ops group", "pending", "provisioning_preflight_pending"), [provider("feishu")])) },
  { key: "bot-removed", label: "#partners", manager: true, client: fixedClient(state(true, link("feishu", "Partners", "paused", "provider_bot_removed"), [provider("feishu")])) },
  { key: "stuck", label: "#launch", manager: true, client: fixedClient(state(true, link("slack", "launch-team", "stuck"), [provider("slack")])) },
  { key: "not-linked", label: "#eng", manager: true, client: fixedClient(state(true, null, [provider("slack"), provider("feishu")])) },
  { key: "none-connected", label: "#sales", manager: true, client: fixedClient(state(true, null, [provider("slack", NOT_CONNECTED), provider("feishu", NOT_CONNECTED)])) },
  // A member: no buttons, no Feishu group name, and who can fix it.
  { key: "member", label: "#partners", manager: false, client: fixedClient(state(false, link("feishu", null, "paused", "provider_bot_removed"), [provider("feishu", { conversationsPath: null })])) },
];

/** Feishu's flag off (production): a Slack link, a channel Slack can link, and Slack not connected yet. */
const ROWS_FEISHU_OFF: Array<{ key: string; label: string; client: ImBridgesClient; manager: boolean }> = [
  { key: "syncing", label: "#launch", manager: true, client: fixedClient(state(true, link("slack", "launch-team", "syncing"), [provider("slack"), provider("feishu", DISABLED)])) },
  { key: "not-linked", label: "#eng", manager: true, client: fixedClient(state(true, null, [provider("slack"), provider("feishu", DISABLED)])) },
  { key: "none-connected", label: "#sales", manager: true, client: fixedClient(state(true, null, [provider("slack", NOT_CONNECTED), provider("feishu", DISABLED)])) },
];

type RowCaseId = "components.settings.im-bridges.channel-rows" | "components.settings.im-bridges.channel-rows.dark" | "components.settings.im-bridges.channel-rows-feishu-off";
const isRowCase = (caseId: CaseId): caseId is RowCaseId => caseId.startsWith("components.settings.im-bridges.channel-rows");

const DIALOGS: Record<Exclude<CaseId, RowCaseId>, ImBridgesClient> = {
  "components.settings.im-bridges.link-dialog-feishu": fixedClient(state(true, null, [provider("slack", NOT_CONNECTED), provider("feishu")])),
  "components.settings.im-bridges.link-dialog-providers.dark": fixedClient(state(true, null, [provider("slack"), provider("feishu")])),
  "components.settings.im-bridges.link-dialog-attention": fixedClient(state(true, null, [
    provider("slack", NOT_CONNECTED),
    provider("feishu", { usable: false, unusableReason: "needs_attention", attentionReason: "reauth_required", conversationsPath: null }),
  ])),
  "components.settings.im-bridges.link-dialog-change": fixedClient(state(true, link("feishu", "Design group", "syncing"), [provider("slack"), provider("feishu")])),
  "components.settings.im-bridges.link-dialog-feishu-off": fixedClient(state(true, null, [provider("slack"), provider("feishu", DISABLED)])),
};

const CHINESE: ReadonlySet<CaseId> = new Set([
  "components.settings.im-bridges.channel-rows.dark",
  "components.settings.im-bridges.link-dialog-providers.dark",
]);

const nothing = () => {};

export function ChannelImBridgeCase({ caseId }: { caseId: CaseId }) {
  const scene = isRowCase(caseId)
    ? (
      <ListRowGroup>
        {(caseId === "components.settings.im-bridges.channel-rows-feishu-off" ? ROWS_FEISHU_OFF : ROWS).map((row) => (
          <ChannelImBridgeRow key={row.key} client={row.client} channelId={uuid(1)} channelLabel={row.label} canManageHint={row.manager} />
        ))}
      </ListRowGroup>
    )
    : (
      <ImBridgeLinkDialog
        client={DIALOGS[caseId]}
        channelId={uuid(1)}
        channelLabel="#design"
        onClose={nothing}
        onChanged={nothing}
        onOpenConnection={nothing}
      />
    );
  return (
    <div data-visual-case={caseId} className="bg-layer-canvas p-4">
      <div data-shot="scene" className="w-[560px]">
        {CHINESE.has(caseId) ? <ChineseIntl>{scene}</ChineseIntl> : scene}
      </div>
    </div>
  );
}
