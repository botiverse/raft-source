import { useState } from "react";
import api from "../src/api/client";
import { McpModelAccountsSection } from "../src/components/settings/mcpApps/accountModel/McpModelAccountsSection";
import type { McpModelAccountsView, McpModelAgent, McpModelPersonalAccount, McpModelSharedAccount, McpSharedAccountChange } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";

// App detail › 账号 in the MCP account model (#wg-apps-ux:#61, spec "MCP 账号结构" §1–4), for Kirby's review: the real
// McpModelAccountsSection on Notion, every button from the answer's own flags, in zh-CN (the spec's words), light and
// dark, at desktop (1280 viewport, the App detail panel's 560px column) and phone (390).
//
// admin (Ada): the shared account team@acme.com, 「全部 Agent，除了 Scout」, 选择 Agent and ⋯ (重新登录, 移除); Bob's account given
// to Juno with 「不用这个账号」 for Juno and Scout 「被排除，用不了这个账号」 (members can't connect their own: the switch is
// off); Cara's account, its sign-in expired, given to Mira; no 移除 on either (an admin can't remove someone else's
// account: canRemove off); 连接账号; the members switch with its helper.
// member (Cindy): the same App as a member sees it: the shared account's label (the server sends it to everyone), none
// on Bob's, no button on either, no switch; 连接账号 (members may connect their own).
// owner (Dan, who made Juno): 我的账号 dan@acme.com given to Atlas and Penny (the owner gives it, nobody else asked);
// Bob's account given to Juno, with 「不用这个账号」 (Dan may take his Agent off it); 选择 Agent on his own row, so
// no footer button (nothing else for him to connect).
//
// Round 2 (#wg-apps-ux:#64, several shared accounts per App), all as the admin, phone at 360:
// multi: the default team@acme.com 「默认」 (全部 Agent，除了 Scout), then ops@acme.com 「只给 Rex、Iris 和 Scout」 with Iris
// 「在用自己的账号」 under it, then lab@acme.com 「只给 Atlas，还有 2 个你看不到的」 with its sign-in expired; Bob's account.
// no-default: the two named accounts and no default: the helper line above them says what that means and where to fix it.
// make-default: multi with ops@acme.com's 设为默认 pressed: the confirm after its dry run, 3 Agents moving to it (one the
// viewer can't see), Scout losing Notion and why (excluded from the default, named on ops before), in one sentence.
// make-default-none: the same 设为默认 when no Agent would switch or lose Notion: the question alone, the primary button.

type Role = "admin" | "member" | "owner" | "multi" | "no-default" | "make-default" | "make-default-none";
type Width = "desktop" | "phone";
type Theme = "light" | "dark";
const ROLES: readonly Role[] = ["admin", "member", "owner", "multi", "no-default", "make-default", "make-default-none"];
const ROUND_TWO: ReadonlySet<Role> = new Set(["multi", "no-default", "make-default", "make-default-none"]);
const WIDTHS: readonly Width[] = ["desktop", "phone"];
const THEMES: readonly Theme[] = ["light", "dark"];
const caseIdOf = (role: Role, width: Width, theme: Theme) => `components.mcp-account-model.${role}.${width}.${theme}`;
export const MCP_ACCOUNT_MODEL_CASE_IDS: readonly string[] = ROLES.flatMap((role) => WIDTHS.flatMap((width) => THEMES.map((theme) => caseIdOf(role, width, theme))));

const APP_ID = "app-notion";
const AGENTS = [
  { id: "atlas", name: "atlas", displayName: "Atlas" },
  { id: "scout", name: "scout", displayName: "Scout" },
  { id: "juno", name: "juno", displayName: "Juno" },
  { id: "penny", name: "penny", displayName: "Penny" },
  { id: "mira", name: "mira", displayName: "Mira" },
  { id: "rex", name: "rex", displayName: "Rex" },
  { id: "iris", name: "iris", displayName: "Iris" },
];
const ADA = { id: "u-ada", name: "ada", displayName: "Ada", role: "admin" } as const;
const VIEWERS: Record<Role, { id: string; name: string; displayName: string; role: "admin" | "member" }> = {
  admin: ADA,
  multi: ADA,
  "no-default": ADA,
  "make-default": ADA,
  "make-default-none": ADA,
  member: { id: "u-cindy", name: "cindy", displayName: "Cindy", role: "member" },
  owner: { id: "u-dan", name: "dan", displayName: "Dan", role: "member" },
};

const agent = (agentId: string, overrides: Partial<McpModelAgent> = {}): McpModelAgent => ({
  agentId, excluded: false, uses: { kind: "shared" }, status: "ready", ...overrides,
});
const AGENT_USES: McpModelAgent[] = [
  agent("atlas"),
  agent("scout", { excluded: true, uses: { kind: "none", reason: "excluded" }, status: "none" }),
  agent("juno", { uses: { kind: "personal", accountId: "acc-bob", ownerUserId: "u-bob", ownerDisplayName: "Bob" } }),
  agent("penny", { uses: { kind: "personal", accountId: "acc-dan", ownerUserId: "u-dan", ownerDisplayName: "Dan" } }),
  agent("mira", { uses: { kind: "personal", accountId: "acc-cara", ownerUserId: "u-cara", ownerDisplayName: "Cara" }, status: "needs_sign_in" }),
];
const personal = (overrides: Partial<McpModelPersonalAccount> & Pick<McpModelPersonalAccount, "accountId" | "owner">): McpModelPersonalAccount => ({
  isMine: false, label: null, status: "ready", agents: [], canEdit: false, canSignIn: false, canRemove: false, ...overrides,
});
const BOB = { userId: "u-bob", displayName: "Bob" };
const shared = (overrides: Partial<McpModelSharedAccount> & Pick<McpModelSharedAccount, "accountId">): McpModelSharedAccount => ({
  isDefault: true, status: "ready", label: null, signedInBy: { userId: "u-ada", displayName: "Ada" }, createdAt: "2026-11-01T09:00:00.000Z",
  canSignIn: false, canRemove: false, agents: [], hiddenAgentCount: 0, canEditAgents: false, canMakeDefault: false, removalLeavesWithoutAccount: [],
  ...overrides,
});
const TEAM = (admin: boolean) => shared({ accountId: "acc-team", label: "team@acme.com", canSignIn: admin, canRemove: admin });
const CARA = { userId: "u-cara", displayName: "Cara" };

const OPS = shared({
  accountId: "acc-ops", isDefault: false, label: "ops@acme.com", createdAt: "2026-11-20T09:00:00.000Z", canSignIn: true, canRemove: true, canEditAgents: true, canMakeDefault: true,
  agents: [{ agentId: "rex", canTakeOff: true, status: "active" }, { agentId: "iris", canTakeOff: true, status: "uses_personal" }, { agentId: "scout", canTakeOff: true, status: "active" }],
});
const LAB = shared({
  accountId: "acc-lab", isDefault: false, label: "lab@acme.com", status: "needs_sign_in", createdAt: "2026-11-28T09:00:00.000Z", canSignIn: true, canRemove: true, canEditAgents: true, canMakeDefault: true,
  agents: [{ agentId: "atlas", canTakeOff: true, status: "active" }], hiddenAgentCount: 2,
});
const ADMIN_CAN = { connectShared: true, connectPersonal: true, manageExclusions: true, addShared: true };
const MULTI: McpModelAccountsView = {
  appId: APP_ID,
  authMode: "oauth",
  membersCanConnect: true,
  can: ADMIN_CAN,
  tools: { known: true, items: [], source: "app" },
  excludedAgentIds: ["scout"],
  exclusions: [{ agentId: "scout", setBy: "admin", adminExcluded: true, creatorOff: false }],
  shared: TEAM(true),
  sharedAccounts: [TEAM(true), OPS, LAB],
  personal: [personal({ accountId: "acc-bob", owner: BOB, label: "bob@acme.com", agents: [{ agentId: "juno", canTakeBack: true, status: "active" }] })],
  agents: AGENT_USES,
};
/** ops@acme.com made the default: Atlas, Penny, Mira and one hidden move to it; Scout, excluded from the default, loses it. */
const MAKE_DEFAULT_DRY_RUN: McpSharedAccountChange = {
  accountId: "acc-ops",
  dryRun: true,
  previousDefaultAccountId: "acc-team",
  excludedNamedDropped: { count: 1, agentIds: ["scout"] },
  impact: { changedAccount: 4, changedAccountAgentIds: ["atlas", "penny", "mira"], lostAccess: 1, lostAccessAgentIds: ["scout"] },
};
/** The same, when no Agent would switch to it or lose Notion. */
const MAKE_DEFAULT_NO_IMPACT: McpSharedAccountChange = {
  accountId: "acc-ops",
  dryRun: true,
  previousDefaultAccountId: "acc-team",
  impact: { changedAccount: 0, changedAccountAgentIds: [], lostAccess: 0, lostAccessAgentIds: [] },
};

const VIEWS: Record<Role, McpModelAccountsView> = {
  multi: MULTI,
  "make-default": MULTI,
  "make-default-none": MULTI,
  "no-default": { ...MULTI, shared: null, sharedAccounts: [OPS, { ...LAB, status: "ready" }] },
  admin: {
    appId: APP_ID,
    authMode: "oauth",
    membersCanConnect: false,
    can: { connectShared: true, connectPersonal: true, manageExclusions: true },
    tools: { known: true, items: [], source: "app" },
    excludedAgentIds: ["scout"],
    shared: TEAM(true),
    sharedAccounts: [TEAM(true)],
    personal: [
      personal({
        accountId: "acc-bob", owner: BOB, label: "bob@acme.com",
        agents: [{ agentId: "juno", canTakeBack: true, status: "active" }, { agentId: "scout", canTakeBack: true, status: "disabled_by_admin" }],
      }),
      personal({ accountId: "acc-cara", owner: CARA, label: "cara@acme.com", status: "needs_sign_in", agents: [{ agentId: "mira", canTakeBack: true, status: "active" }] }),
    ],
    agents: AGENT_USES,
  },
  member: {
    appId: APP_ID,
    authMode: "oauth",
    membersCanConnect: true,
    can: { connectShared: false, connectPersonal: true, manageExclusions: false },
    tools: { known: true, items: [], source: "app" },
    excludedAgentIds: ["scout"],
    shared: TEAM(false),
    sharedAccounts: [TEAM(false)],
    personal: [personal({ accountId: "acc-bob", owner: BOB, agents: [{ agentId: "juno", canTakeBack: false, status: "active" }] })],
    agents: AGENT_USES,
  },
  owner: {
    appId: APP_ID,
    authMode: "oauth",
    membersCanConnect: true,
    can: { connectShared: false, connectPersonal: true, manageExclusions: false },
    tools: { known: true, items: [], source: "app" },
    excludedAgentIds: ["scout"],
    shared: TEAM(false),
    sharedAccounts: [TEAM(false)],
    personal: [
      personal({
        accountId: "acc-dan", isMine: true, owner: { userId: "u-dan", displayName: "Dan" }, label: "dan@acme.com",
        agents: [{ agentId: "atlas", canTakeBack: false, status: "active" }, { agentId: "penny", canTakeBack: false, status: "active" }], canEdit: true, canSignIn: true, canRemove: true,
      }),
      personal({ accountId: "acc-bob", owner: BOB, agents: [{ agentId: "juno", canTakeBack: true, status: "active" }] }),
    ],
    agents: AGENT_USES,
  },
};

const reload = async () => {};
const NO_HEADERS: readonly string[] = [];

export function McpAccountModelCase({ caseId }: { caseId: string }) {
  const [, role, width] = caseId.replace("components.mcp-account-model.", "").match(/^(admin|member|owner|multi|no-default|make-default-none|make-default)\.(desktop|phone)/u) ?? [];
  const viewerRole = (role ?? "admin") as Role;
  const [ready] = useState(() => {
    const viewer = VIEWERS[viewerRole];
    useAuthStore.setState({ user: { id: viewer.id, name: viewer.name, displayName: viewer.displayName } } as never);
    useAgentStore.setState({ agents: AGENTS } as never);
    const server = { id: "server-acme", name: "Acme", slug: "acme", role: viewer.role };
    useServerStore.setState({ servers: [server], current: server } as never);
    // 设为默认's dry run (and anything else the section asks) answers from the fixture.
    const dryRun = viewerRole === "make-default-none" ? MAKE_DEFAULT_NO_IMPACT : MAKE_DEFAULT_DRY_RUN;
    api.put = (async (url: string) => (url.startsWith("/mcp/accounts/acc-ops/default") ? { data: dryRun } : { data: {} })) as typeof api.put;
    return true;
  });
  if (!ready) return null;
  // Round 2's phone shots are at 360, the narrowest phone the design holds.
  const columnWidth = width === "phone" ? (ROUND_TWO.has(viewerRole) ? 360 : 390) : 560;
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="bg-layer-canvas p-4" style={{ width: columnWidth }}>
        <McpModelAccountsSection appId={APP_ID} appName="Notion" logoUrl={null} view={VIEWS[viewerRole]} headerNames={NO_HEADERS} onReload={reload} />
      </div>
    </main>
  );
}
