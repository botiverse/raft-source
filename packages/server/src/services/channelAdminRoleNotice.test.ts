import { test } from "vitest";
import assert from "node:assert/strict";
import { CHANNEL_ADMIN_CAPABILITIES } from "@botiverse/raft-shared";
import type { ChannelActorContext } from "../lib/channelActorPermissions";
import {
  CHANNEL_ADMIN_CAPABILITY_COMMANDS,
  channelAdminCapabilitiesFor,
  channelAdminCommandsFor,
  channelAdminRoleHintText,
  channelAdminRoleLine,
} from "./channelAdminRoleNotice";

function context(overrides: Partial<ChannelActorContext> = {}): ChannelActorContext {
  return {
    actorType: "agent",
    actorId: "agent-1",
    serverId: "server-1",
    channelId: "channel-1",
    channelType: "channel",
    channelName: "proj-x",
    channelArchivedAt: null,
    channelDeletedAt: null,
    serverRole: "member",
    channelRole: "member",
    channelAuthorityRevision: 1,
    isChannelMember: true,
    canAccessChannel: true,
    supportsChannelRoles: true,
    admissionClass: "current_member",
    channelAdminBasis: null,
    ...overrides,
  };
}

const hostEntry = { isHostEntry: true, inherited: false, appointed: false, hostCannotDisconnect: false, recoverableByHostAdmin: false };

test("every capability a channel admin role grants names its command, and only those", () => {
  assert.deepEqual(Object.keys(CHANNEL_ADMIN_CAPABILITY_COMMANDS).sort(), [...CHANNEL_ADMIN_CAPABILITIES].sort());
  assert.deepEqual(CHANNEL_ADMIN_CAPABILITY_COMMANDS, {
    editChannelMetadata: "raft channel update",
    archiveChannels: "raft channel archive",
    removeChannelMembers: "raft channel remove-member",
    changeChannelMemberRoles: "raft channel set-role",
  });
});

test("the commands follow the permission rule: all four on a public or private channel, no set-role on a joint channel", () => {
  const all = ["raft channel update", "raft channel archive", "raft channel remove-member", "raft channel set-role"];
  // Read after the change: made admin (role admin) and removed (role member) name the same set.
  for (const channelRole of ["admin", "member"] as const) {
    assert.deepEqual(channelAdminCommandsFor(context({ channelRole })), all);
    assert.deepEqual(channelAdminCommandsFor(context({ channelRole, channelType: "private" })), all);
    // A host-appointed admin of a joint channel manages it but does not change roles
    // (channelActorHasCapability: changeChannelMemberRoles is the host's owners/admins').
    assert.deepEqual(
      channelAdminCommandsFor(context({ channelRole, channelType: "joint", jointAuthority: { ...hostEntry, appointed: channelRole === "admin" } })),
      ["raft channel update", "raft channel archive", "raft channel remove-member"],
    );
  }
});

test("the line and the hint, in Sage's wording", () => {
  assert.equal(channelAdminRoleLine({ actor: "@tygg", agentName: "Hopper", channelName: "proj-x", madeAdmin: true }), "@tygg made @Hopper a channel admin of #proj-x.");
  assert.equal(channelAdminRoleLine({ actor: "@tygg", agentName: "Hopper", channelName: "proj-x", madeAdmin: false }), "@tygg removed @Hopper as a channel admin of #proj-x.");
  // The hint takes the capabilities and names their commands itself (a command string is not an input).
  const capabilities = channelAdminCapabilitiesFor(context());
  assert.deepEqual(capabilities.map((capability) => CHANNEL_ADMIN_CAPABILITY_COMMANDS[capability]), channelAdminCommandsFor(context()));
  assert.equal(
    channelAdminRoleHintText({ channelName: "proj-x", madeAdmin: true, capabilities }).content,
    "You can now manage #proj-x: raft channel update, raft channel archive, raft channel remove-member, raft channel set-role. This applies now. Check with: raft channel members \"#proj-x\"",
  );
  assert.equal(
    channelAdminRoleHintText({ channelName: "proj-x", madeAdmin: false, capabilities }).content,
    "In #proj-x, raft channel update, raft channel archive, raft channel remove-member and raft channel set-role now refuse you. This applies now. Check with: raft channel members \"#proj-x\"",
  );
  assert.equal(
    channelAdminRoleHintText({ channelName: "proj-x", madeAdmin: false, capabilities: capabilities.slice(0, 3) }).content,
    "In #proj-x, raft channel update, raft channel archive and raft channel remove-member now refuse you. This applies now. Check with: raft channel members \"#proj-x\"",
  );
});
