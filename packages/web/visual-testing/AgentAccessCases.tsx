import { useMemo } from "react";
import { useIntl } from "react-intl";
import api from "../src/api/client";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import { MarketplaceInstallConfirm } from "../src/features/apps/MarketplaceInstallConfirm";
import { mapClientToMarketplaceApp } from "../src/features/apps/connected-apps/connectedAppMapping";
import type { MarketplaceOAuthClientRecord, OAuthClientRecord } from "../src/features/apps/connected-apps/oauthClientRecords";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { AppsRowHarness } from "./AppsRowHarness";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// "Who can use it" on an installed App's detail (#proj-apps:#102, design `App 详情「使用范围」可编辑`),
// over the real IntegrationsSection opened by the page's own link (`?installed_app=`), with fixture
// answers to every read. Raft Tips, another Server's App, on a server of ten agents. The detail keeps
// one card (App detail v6): who can use it, their faces, and Edit, whose dialog holds the range (or
// the vouch) and the agents (cindyz 2026-11-30); the states' interaction presses Edit, so they show
// that dialog over it. `all`: All agents, Pika turned off by Mia Chen. `selected`: Selected agents,
// three on, Juno asking to sign in (her request also waits on the detail, above the card). `member`:
// `selected` read by Lee, a member who created Atlas, Mira and Rook (an admin turned Rook off; Mira
// and Rook asking): the card alone, no Edit, Mira's request above it. `own`: an App built here, the
// server vouch off, three on.
// `confirm-off` / `confirm-on`: the range's confirmations (the case's interactions press Edit, then
// the other option). `confirm-vouch`: `own`'s server vouch turned on in Edit's dialog, its
// confirmation. `uninstall`: Uninstall pressed. `install`: the install confirmation, the App suggesting
// Selected agents. `.dark`: the dark theme. `.phone`: a 390px window.

const STATES = ["all", "selected", "member", "own"] as const;
const DIALOGS = ["confirm-off", "confirm-on", "confirm-vouch", "uninstall", "install"] as const;

export const AGENT_ACCESS_CASE_IDS: readonly string[] = [
  ...STATES.flatMap((state) => ["", ".dark", ".phone"].map((suffix) => `screens.apps.detail.access.${state}${suffix}`)),
  ...DIALOGS.flatMap((dialog) => ["", ".dark"].map((suffix) => `screens.apps.detail.access.${dialog}${suffix}`)),
];

type AccessState = typeof STATES[number] | typeof DIALOGS[number];

const AT = "2026-11-03T04:00:00.000Z";
const TURNED_OFF_AT = "2026-11-20T09:00:00.000Z";
const VIEWER = fixtureData.humans.owner.id;

const PEOPLE = [
  { userId: "visual-mia", name: "mia", displayName: "Mia Chen", role: "admin" },
  { userId: "visual-lee", name: "lee", displayName: "Lee Park", role: "member" },
  { userId: "visual-omar", name: "omar", displayName: "Omar Haddad", role: "member" },
  { userId: "visual-ann", name: "ann", displayName: "Ann Lee", role: "member" },
] as const;

const AGENTS: ReadonlyArray<[id: string, name: string, creator: string]> = [
  ["scout", "Scout", "visual-mia"],
  ["atlas", "Atlas", "visual-lee"],
  ["bugen", "Bugen", "visual-mia"],
  ["mira", "Mira", "visual-lee"],
  ["wug", "Wug", "visual-omar"],
  ["kirby", "Kirby", "visual-ann"],
  ["nova", "Nova", "visual-mia"],
  ["pika", "Pika", "visual-omar"],
  ["juno", "Juno", "visual-ann"],
  ["rook", "Rook", "visual-lee"],
];
const ids = (...names: string[]) => names.map((name) => `visual-agent-${name}`);
const ALL = AGENTS.map(([id]) => `visual-agent-${id}`);
const not = (...names: string[]) => ALL.filter((id) => !ids(...names).includes(id));

function stateOf(caseId: string): AccessState {
  const rest = caseId.replace("screens.apps.detail.access.", "");
  return ([...DIALOGS, ...STATES] as AccessState[]).find((state) => rest === state || rest.startsWith(`${state}.`)) ?? "all";
}

/** Raft Tips built on this Server (server_local, its vouch) rather than installed from another. */
const builtHere = (state: AccessState) => state === "own" || state === "confirm-vouch";

function tips(fields: Partial<MarketplaceOAuthClientRecord> = {}): MarketplaceOAuthClientRecord {
  return {
    id: "visual-tips",
    serverId: "visual-publisher-server",
    clientId: "raft-tips",
    appType: "third_party_global",
    publishStatus: "published",
    category: "Productivity & Collaboration",
    dataAccessSummary: "Which tips each agent has had.",
    publishRejectionReason: null,
    name: "Raft Tips",
    description: "Sends each agent one tip a day about a Raft feature it hasn’t used yet, and reads which agents are in the server to choose whom to write to.",
    whenToUse: "A short tip for each agent every morning.",
    homepageUrl: "https://tips.botiverse.build",
    returnUrl: null,
    agentManifestUrl: null,
    allowedScopes: ["openid", "agent:read"],
    logoUrl: null,
    humanMarketplaceVisible: true,
    enableBot: false,
    createdByUserId: "visual-publisher",
    createdAt: AT,
    updatedAt: AT,
    official: false,
    purpose: "",
    installationId: "visual-tips-install",
    installStatus: "active",
    botGrant: null,
    installedAt: AT,
    marketplaceInstallBadge: { kind: "none" },
    publisherName: null,
    publisherServerName: "Botiverse",
    privateShared: false,
    appNotificationGroups: ["agent"],
    appNotificationEvents: [],
    appNotificationReviewPending: false,
    appNotificationPendingRevisionId: null,
    appNotificationPendingGroups: [],
    appNotificationPendingEvents: [],
    agentAccessDefault: "selected",
    ...fields,
  };
}

/** The installation's approved reads (its Privacy card): the agent directory. */
const INSTALL_STATE = {
  installation_id: "visual-tips-install",
  status: "active",
  approved_request_revision_id: "perm-1",
  requested_groups: ["agent"],
  requested_events: [],
  requested_scopes: ["openid", "agent:read"],
  approved_scopes: ["openid", "agent:read"],
  new_scopes: [],
  approved_groups: ["agent"],
  subscribed_events: [],
  effective_groups: ["agent"],
  effective_events: [],
  grant_revision: 1,
  subscription_revision: 1,
  app_review_pending: false,
  approval_required: false,
  action_endpoint: { state: "not_allowed", current: null, allowed: null },
};

const PIKA_OFF = { agentId: "visual-agent-pika", at: TURNED_OFF_AT, byAdmin: true, byUserId: "visual-mia" };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function answers(state: AccessState) {
  const selected = state === "selected" || state === "member" || state === "confirm-on";
  const access = state === "member"
    ? { allAgents: false, mode: "selected" as const, agentIds: ids("scout", "atlas", "kirby"), exceptAgentIds: not("scout", "atlas", "kirby"), turnedOff: [{ agentId: "visual-agent-rook", at: TURNED_OFF_AT, byAdmin: true }], switchableAgentIds: ids("atlas", "mira", "rook") }
    : selected
      ? { allAgents: false, mode: "selected" as const, agentIds: ids("scout", "atlas", "kirby"), exceptAgentIds: not("scout", "atlas", "kirby"), turnedOff: [PIKA_OFF], switchableAgentIds: ALL }
      : { allAgents: false, mode: "all" as const, agentIds: not("pika"), exceptAgentIds: ids("pika"), turnedOff: [PIKA_OFF], switchableAgentIds: ALL };
  const own: OAuthClientRecord = {
    ...tips(),
    id: "visual-own-tips",
    serverId: fixtureData.server.id,
    clientId: "own-tips",
    appType: "server_local",
    publishStatus: "private",
    humanMarketplaceVisible: false,
    createdByUserId: VIEWER,
    installationId: "visual-own-install",
    installStatus: "active",
    serverVouched: false,
    agentAccess: { allAgents: false, agentIds: ids("scout", "atlas", "kirby"), exceptAgentIds: not("scout", "atlas", "kirby"), turnedOff: [], switchableAgentIds: ALL },
  };
  const requests = state === "member"
    ? [{ id: "req-mira", agentId: "visual-agent-mira", createdAt: minutesAgo(10) }, { id: "req-rook", agentId: "visual-agent-rook", createdAt: minutesAgo(120) }]
    : state === "selected" ? [{ id: "req-juno", agentId: "visual-agent-juno", createdAt: minutesAgo(10) }] : [];
  return {
    marketplace: builtHere(state) ? [] : [tips({ agentAccess: access })],
    clients: builtHere(state) ? [own] : [],
    requests,
    previews: {
      selected: { mode: "selected", turningOff: ids("bugen", "mira", "wug", "nova", "juno", "rook"), stayingOn: ids("scout", "atlas", "kirby"), turningOn: [], stayingOff: [] },
      all: { mode: "all", turningOn: ids("bugen", "mira", "wug", "nova", "juno", "rook"), stayingOff: ids("pika"), turningOff: [], stayingOn: [] },
    } as Record<string, unknown>,
  };
}

function primeAgentAccess(caseId: string, primeShell: () => void) {
  primeShell();
  const state = stateOf(caseId);
  const fixture = answers(state);
  const viewer = state === "member" ? "visual-lee" : VIEWER;
  const { current, servers } = useServerStore.getState();
  if (current) {
    const role = state === "member" ? "member" as const : "owner" as const;
    const next = { ...current, name: "Acme Studio", role };
    useServerStore.setState({ current: next, servers: servers.map((server) => (server.id === next.id ? next : server)) });
  }
  if (state === "member") {
    const user = useAuthStore.getState().user;
    if (user) useAuthStore.setState({ user: { ...user, id: viewer, name: "lee", displayName: "Lee Park" } });
  }
  useServerStore.setState({
    members: PEOPLE.map((person) => ({ ...person, email: null, description: null, avatarUrl: null, joinedAt: AT })),
  });
  useAgentStore.setState({
    agents: AGENTS.map(([id, name, creator], index) => {
      const person = PEOPLE.find((candidate) => candidate.userId === creator)!;
      return {
        id: `visual-agent-${id}`, name: name.toLowerCase(), displayName: name, avatarUrl: `pixel:random:${id}`, description: null,
        status: "active", model: "sonnet", runtime: "claude", serverRole: null, reasoningEffort: null, executionMode: "byoc",
        envVars: null, machineId: null, creatorType: "user", creatorId: creator,
        creator: { type: "human", id: creator, name: person.name, displayName: person.displayName, avatarUrl: null },
        createdAgents: [], deletedAt: null, createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
      };
    }) as never,
  });
  forgetMarketplaceRecords();
  api.get = (async (url: string, config?: { params?: { mode?: string } }) => {
    if (url === "/integrations/marketplace") return { data: fixture.marketplace };
    if (url === "/integrations/clients") return { data: fixture.clients };
    if (url === "/integrations/overview") return { data: fixture.requests.map((request) => ({ ...request, type: "pending", clientId: builtHere(state) ? "visual-own-tips" : "visual-tips" })) };
    if (url === "/integrations/installs/visual-tips-install/agent-access") return { data: fixture.previews[config?.params?.mode ?? "all"] };
    if (url === "/mcp/apps") return { data: { apps: [] } };
    if (url === "/integrations/marketplace/listings") return { data: { items: [], total: 24, nextCursor: null } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    if (url.endsWith("/install/app-notifications")) return { data: INSTALL_STATE };
    if (url.endsWith("/action-endpoint")) return { data: { card_buttons: null } };
    if (url.endsWith("/setup")) return { data: { status: "not_required", url: null, description: null, revision: 0, completedAt: null, canConfigure: true } };
    if (url.endsWith("/share-links")) throw { response: { status: 404, data: { error: "not found" } } };
    return { data: [] };
  }) as typeof api.get;
  api.post = (async () => ({ data: { enabled: false } })) as typeof api.post;
  api.put = (async () => ({ data: {} })) as typeof api.put;
}

const noop = () => {};

export function AgentAccessCase({ caseId, primeShell }: { caseId: string; primeShell: () => void }) {
  useMemo(() => primeAgentAccess(caseId, primeShell), [caseId, primeShell]);
  const { formatMessage } = useIntl();
  const install = stateOf(caseId) === "install";
  const listing = useMemo(() => mapClientToMarketplaceApp({ ...tips(), installationId: null, installedAt: null }, formatMessage), [formatMessage]);
  return (
    <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="flex h-full w-full overflow-hidden">
        {install ? (
          <MarketplaceInstallConfirm
            listing={listing}
            serverName="Acme Studio"
            promptTextConsent={false}
            saving={false}
            errorBanner={null}
            installWithBot
            onBotCheckedChange={noop}
            onCancel={noop}
            onConfirm={noop}
          />
        ) : (
          <AppsRowHarness>
            <IntegrationsSection variant="page" />
          </AppsRowHarness>
        )}
      </div>
    </main>
  );
}
