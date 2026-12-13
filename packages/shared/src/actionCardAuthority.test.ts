import assert from "node:assert/strict";
import { ACTION_CARD_TYPES_WITHOUT_AUTHORITY, actionCardTypeAuthority } from "./actionCardAuthority";
import { STORED_ACTION_CARD_ACTION_TYPES } from "./actionCards";
import { hasServerCapability, MANAGEABLE_SERVER_ROLES } from "./serverPermissions";

test("every stored action card type has an authority row with a reason", () => {
  for (const type of STORED_ACTION_CARD_ACTION_TYPES) {
    const authority = actionCardTypeAuthority(type);
    assert.ok(authority.why.length > 0, type);
  }
});

test("only types that take no server permission are open to a Guest (the web's list derives from this)", () => {
  assert.deepEqual(
    [...ACTION_CARD_TYPES_WITHOUT_AUTHORITY].sort(),
    // request:prepare (RFC 085): only the person named decides (never a Guest: prepare refuses one), on their route's checks.
    ["agent:approve_call", "feedback:submit", "question:ask", "request:prepare"],
  );
});

test("agent:migrate takes what POST /api/agents/:id/migrate takes: the Agent's creator, or migrateAgents", () => {
  // `agent`: the server checks the card's agentId with userCanActOnAgentResource(role, user, agent, "migrateAgents"),
  // the rule the migrate route checks (currentUserCanActOnAgent(..., "migrateAgents")).
  assert.deepEqual(
    { ...actionCardTypeAuthority("agent:migrate"), why: undefined },
    { kind: "agent", capability: "migrateAgents", why: undefined },
  );
});

test("channel:create takes the capability of the card's visibility (POST /api/channels' rule)", () => {
  const capabilityFor = (payload?: unknown) => {
    const authority = actionCardTypeAuthority("channel:create", payload);
    return authority.kind === "none" ? null : authority.capability;
  };
  assert.equal(capabilityFor({ type: "channel:create", name: "x", visibility: "private" }), "createPrivateChannels");
  assert.equal(capabilityFor({ type: "channel:create", name: "x", visibility: "public" }), "createPublicChannels");
  // The schema's default is public.
  assert.equal(capabilityFor({ type: "channel:create", name: "x" }), "createPublicChannels");
  assert.equal(capabilityFor(), "createPublicChannels");
});

test("channel:invite_external takes what POST /api/channels/:id/external-invites takes: the host's owner or admin, never a member or Guest (#wg-rbac:#123)", () => {
  const authority = actionCardTypeAuthority("channel:invite_external");
  assert.equal(authority.kind, "capability");
  const capability = authority.kind === "capability" ? authority.capability : null;
  assert.equal(capability, "federateChannels");
  // The route's assertHostAdmin admits exactly owner and admin; the capability must say the same.
  assert.deepEqual([...MANAGEABLE_SERVER_ROLES, "guest" as const].filter((role) => hasServerCapability(role, capability!)), ["owner", "admin"]);
});

test("agent:create_external takes what Connect external agent takes: createAgents (each channel's own add rule is checked at confirm)", () => {
  assert.deepEqual(
    { ...actionCardTypeAuthority("agent:create_external"), why: undefined },
    { kind: "capability", capability: "createAgents", why: undefined },
  );
});
