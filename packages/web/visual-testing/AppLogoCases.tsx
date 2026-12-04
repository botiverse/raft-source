import { useMemo } from "react";
import type { ReactNode } from "react";
import { MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import api from "../src/api/client";
import AgentAppAccessTab from "../src/components/agent/AgentAppAccessTab";
import type { AgentIntegrationItem } from "../src/components/agent/agentAppGrants";
import type { McpAccountRow, McpAccountsView } from "../src/components/settings/mcpApps/mcpAppApi";
import { IntegrationsSection } from "../src/features/apps/IntegrationsSection";
import type { MarketplaceOAuthClientRecord } from "../src/features/apps/connected-apps/oauthClientRecords";
import { AppAuthorizationsTab } from "../src/features/settings/appAuthorizations/AppAuthorizationsTab";
import { forgetMarketplaceRecords } from "../src/lib/marketplaceRecords";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import type { LinkPreviewChoices } from "../src/store/linkPreviewChoicesStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { AppsRowHarness } from "./AppsRowHarness";
import opaqueSquare from "./assets/app-logos/opaque-square.png";
import roundTransparentCorners from "./assets/app-logos/round-transparent-corners.png";
import sparse38Transparent from "./assets/app-logos/sparse-38-transparent.png";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// App logos drawn as identities (ConnectedAppLogo, AvatarSlot type="app") with real PNG icons, on the surfaces
// that show them: the Apps page's cards (`yours`), an App's details head (`detail.<icon>`), an Agent's Apps tab
// (`agent-apps`) and Settings › App authorizations (`settings`), each light and `.dark`. Five Apps, the same on
// every surface: Blocks (a fully opaque square icon), Check (a round logo on a transparent square: ~21% of it
// transparent, its corners), Hexa (a hexagon mark with padding: ~38% transparent), Broken (its icon fails to load)
// and Plain (no icon). A loaded icon has no lavender behind it, inside the sticker's ink edge; Broken and Plain keep
// their initials on the lavender sticker.

const ICONS = { square: opaqueSquare, round: roundTransparentCorners, hex: sparse38Transparent } as const;
const BROKEN_ICON = "https://broken.example.invalid/icon.png";

const SURFACES = ["yours", "detail.square", "detail.round", "detail.hex", "agent-apps", "settings"] as const;
type Surface = typeof SURFACES[number];
export const APP_LOGO_CASE_IDS: readonly string[] = SURFACES.flatMap((surface) => [`screens.apps.logo.${surface}`, `screens.apps.logo.${surface}.dark`]);

const AT = "2026-11-03T04:00:00.000Z";

const APPS: { id: string; name: string; description: string; logoUrl: string | null }[] = [
  { id: "visual-logo-blocks", name: "Blocks", description: "A fully opaque square icon.", logoUrl: ICONS.square },
  { id: "visual-logo-check", name: "Check", description: "A round logo on a transparent square: its corners are transparent.", logoUrl: ICONS.round },
  { id: "visual-logo-hexa", name: "Hexa", description: "A hexagon mark with padding: about 38% of the icon is transparent.", logoUrl: ICONS.hex },
  { id: "visual-logo-broken", name: "Broken", description: "Its icon fails to load: the initials stay.", logoUrl: BROKEN_ICON },
  { id: "visual-logo-plain", name: "Plain", description: "No icon: the initials.", logoUrl: null },
];

function surfaceOf(caseId: string): Surface {
  return SURFACES.find((surface) => caseId === `screens.apps.logo.${surface}` || caseId === `screens.apps.logo.${surface}.dark`) ?? "yours";
}

function installed(app: typeof APPS[number]): MarketplaceOAuthClientRecord {
  return {
    id: app.id,
    serverId: "visual-publisher-server",
    clientId: app.id,
    appType: "third_party_global",
    publishStatus: "published",
    category: "Developer Tools",
    dataAccessSummary: null,
    publishRejectionReason: null,
    name: app.name,
    description: app.description,
    whenToUse: null,
    homepageUrl: `https://${app.id.replace("visual-logo-", "")}.example.com`,
    returnUrl: `https://${app.id.replace("visual-logo-", "")}.example.com/callback`,
    agentManifestUrl: null,
    allowedScopes: ["openid", "profile"],
    logoUrl: app.logoUrl,
    humanMarketplaceVisible: true,
    enableBot: false,
    createdByUserId: "visual-publisher",
    createdAt: AT,
    updatedAt: AT,
    official: false,
    purpose: "",
    installationId: `${app.id}-install`,
    installStatus: "active",
    botGrant: null,
    installedAt: AT,
    marketplaceInstallBadge: { kind: "none" },
    publisherName: null,
    publisherServerName: "Acme",
    privateShared: false,
    appNotificationGroups: [],
    appNotificationEvents: [],
    appNotificationReviewPending: false,
    appNotificationPendingRevisionId: null,
    appNotificationPendingGroups: [],
    appNotificationPendingEvents: [],
  };
}

/** The Apps page (Yours, and an App's details): its reads answered with the five Apps. */
function primeAppsPage(primeShell: () => void) {
  primeShell();
  const marketplace = APPS.map(installed);
  forgetMarketplaceRecords();
  api.get = (async (url: string) => {
    if (url === "/integrations/marketplace") return { data: marketplace };
    if (url === "/integrations/clients") return { data: [] };
    if (url === "/integrations/overview") return { data: [] };
    if (url === "/mcp/apps") return { data: { apps: [] } };
    if (url === "/integrations/marketplace/listings") return { data: { items: [], total: 24, nextCursor: null } };
    if (url === "/integrations/link-preview-consents") return { data: { allowed: [], declined: [] } };
    if (url.endsWith("/share-links") || url.endsWith("/action-endpoint")) throw { response: { status: 404, data: { error: "not found" } } };
    return { data: [] };
  }) as typeof api.get;
  api.post = (async () => ({ data: { enabled: false } })) as typeof api.post;
}

const AGENT_ID = fixtureData.agents.productUx.id;

/** An Agent's Apps tab: an active grant from each of the five Apps. */
function primeAgentApps(primeShell: () => void) {
  primeShell();
  const items: AgentIntegrationItem[] = APPS.map((app) => ({
    id: `${app.id}-grant`,
    type: "active",
    clientId: app.id,
    clientName: app.name,
    clientDescription: app.description,
    clientHomepageUrl: `https://${app.id.replace("visual-logo-", "")}.example.com`,
    clientAgentManifestUrl: null,
    clientLogoUrl: app.logoUrl,
    scopes: ["openid", "profile"],
    createdAt: AT,
    grantSource: "person",
  }));
  api.get = (async (url: string) => {
    if (url === `/integrations/agents/${AGENT_ID}`) return { data: items };
    if (url === `/integrations/agents/${AGENT_ID}/events`) return { data: { events: [], nextCursor: null } };
    if (url === `/mcp/agents/${AGENT_ID}`) return { data: { servers: [] } };
    return { data: [] };
  }) as typeof api.get;
}

/** Settings › App authorizations: an account with each App, and a link-preview choice for each. */
function primeSettings() {
  const viewer = { userId: "u-alice", departed: false, displayName: "Alice" };
  useAuthStore.setState({ user: { id: viewer.userId, name: "alice", displayName: "Alice" } } as never);
  useAgentStore.setState({ agents: [{ id: "atlas", name: "atlas", displayName: "Atlas" }] } as never);
  const server = { id: "server-acme", name: "Acme", slug: "acme", role: "admin" };
  useServerStore.setState({ servers: [server], current: server } as never);
  setServerFeatureFlagForTests(server.id, MCP_PERSONAL_ACCOUNTS_FEATURE_FLAG_KEY, true);
  const mine: McpAccountRow[] = APPS.map((app) => ({
    connectionId: `${app.id}-account`,
    app: { id: app.id, name: app.name, logoUrl: app.logoUrl },
    name: null,
    label: "alice@acme.com",
    kind: "personal",
    owner: viewer,
    signedInBy: viewer,
    status: "ready",
    allAgents: false,
    agents: [{ agentId: "atlas", inExternalChannels: false }],
    createdAt: AT,
  }));
  const accounts: McpAccountsView = { mine, shared: [], members: [], personalAccounts: true };
  const previews: LinkPreviewChoices = {
    allowed: APPS.map((app) => ({ app: { id: app.id, name: app.name, icon: app.logoUrl }, granted_at: AT })),
    declined: [],
  };
  api.get = (async (url: string) => {
    if (url === "/mcp/accounts") return { data: accounts };
    if (url === "/integrations/link-preview-consents") return { data: previews };
    return { data: [] };
  }) as typeof api.get;
}

function Frame({ caseId, children, className = "flex h-full w-full flex-col overflow-hidden" }: { caseId: string; children: ReactNode; className?: string }) {
  return (
    <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className={className}>{children}</div>
    </main>
  );
}

export function AppLogoCase({ caseId, primeShell }: { caseId: string; primeShell: () => void }) {
  const surface = surfaceOf(caseId);
  useMemo(() => {
    if (surface === "agent-apps") primeAgentApps(primeShell);
    else if (surface === "settings") primeSettings();
    else primeAppsPage(primeShell);
  }, [surface, primeShell]);
  if (surface === "agent-apps") {
    return (
      <Frame caseId={caseId} className="w-[720px] p-4">
        <AgentAppAccessTab agentId={AGENT_ID} canManageAgentAccess />
      </Frame>
    );
  }
  if (surface === "settings") {
    return (
      <Frame caseId={caseId} className="w-[720px] p-4">
        <AppAuthorizationsTab />
      </Frame>
    );
  }
  if (surface === "yours") {
    return (
      <Frame caseId={caseId}>
        <IntegrationsSection variant="page" />
      </Frame>
    );
  }
  return (
    <Frame caseId={caseId} className="flex h-full w-full overflow-hidden">
      <AppsRowHarness>
        <IntegrationsSection variant="page" />
      </AppsRowHarness>
    </Frame>
  );
}
