import { useState } from "react";
import { McpAccountAgentPicker } from "../src/components/settings/mcpApps/McpAccountAgentPicker";
import { mcpPickerAgents } from "../src/components/settings/mcpApps/mcpAccountAgentRows";
import type { McpPickerAccount, McpPickerValue } from "../src/components/settings/mcpApps/mcpAccountAgentRows";
import type { McpAppAccountAgent } from "../src/components/settings/mcpApps/mcpAppApi";

// The MCP App account agent picker (RFC 087 §7.2; design p:comp-picker), for Kirby's review:
//
// shared: an admin choosing who uses team@acme.com with All agents off. Atlas is chosen; Penny is
// half-checked under Bob's own account (it takes priority); Scout is pinned to ops@acme.com
// (half-checked, "Uses ops@acme.com") and in an external channel; Juno doesn't have the App yet.
//
// personal: Cara choosing who uses her own account. Juno uses it; Penny uses Bob's account (ticking
// moves it); Scout has the App turned off, so it can't be chosen, and says why.

const SHARED_CASE = "components.mcp-account-agent-picker.shared";
const PERSONAL_CASE = "components.mcp-account-agent-picker.personal";
export const MCP_ACCOUNT_AGENT_PICKER_CASE_IDS = [SHARED_CASE, PERSONAL_CASE] as const;
type CaseId = (typeof MCP_ACCOUNT_AGENT_PICKER_CASE_IDS)[number];

const THIS_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const STORE = [
  { id: "atlas", name: "atlas", displayName: "Atlas", description: "Engineering agent" },
  { id: "penny", name: "penny", displayName: "Penny", description: "Bob's personal agent" },
  { id: "scout", name: "scout", displayName: "Scout", description: "Support and triage" },
  { id: "juno", name: "juno", displayName: "Juno", description: "Cara's personal agent" },
];
const BOB = { isViewer: false, ownerUserId: "u-bob", ownerDisplayName: "Bob" };
const base = (agentId: string, overrides: Partial<McpAppAccountAgent> = {}): McpAppAccountAgent => ({
  agentId, inExternalChannels: false, appExplicitlyOff: false, appEnabled: true, personalAccount: null, sharedPin: null, ...overrides,
});

const CASES: Record<CaseId, { account: McpPickerAccount; rows: McpAppAccountAgent[]; value: McpPickerValue }> = {
  [SHARED_CASE]: {
    account: { kind: "shared", connectionId: THIS_ID },
    rows: [
      base("atlas", { sharedPin: { connectionId: THIS_ID, name: "Team", label: "team@acme.com" } }),
      base("penny", { personalAccount: BOB }),
      base("scout", { inExternalChannels: true, sharedPin: { connectionId: "c-ops", name: "Ops", label: "ops@acme.com" } }),
      base("juno", { appEnabled: false }),
    ],
    value: { allAgents: false, agentIds: ["atlas"] },
  },
  [PERSONAL_CASE]: {
    account: { kind: "personal", connectionId: THIS_ID },
    rows: [
      base("juno", { personalAccount: { isViewer: true, ownerUserId: "u-cara", ownerDisplayName: "Cara", connectionId: THIS_ID } }),
      base("penny", { personalAccount: BOB }),
      base("scout", { appExplicitlyOff: true, appEnabled: false }),
      base("atlas", { inExternalChannels: true }),
    ],
    value: { allAgents: false, agentIds: ["juno"] },
  },
};

export function McpAccountAgentPickerCase({ caseId }: { caseId: CaseId }) {
  const fixture = CASES[caseId];
  const [value, setValue] = useState(fixture.value);
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="p-4" style={{ width: 480 }}>
        <McpAccountAgentPicker account={fixture.account} agents={mcpPickerAgents(fixture.rows, STORE)} value={value} onChange={setValue} />
      </div>
    </main>
  );
}
