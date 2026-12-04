import { beforeEach, describe, expect, it, vi } from "vitest";

const getActorServerRoleInServer = vi.fn();
vi.mock("./actorPermissions", () => ({ getActorServerRoleInServer: (...args: unknown[]) => getActorServerRoleInServer(...args) }));

const { agentServerRoleRequiredBody, AGENT_SERVER_ROLE_REQUIRED_CODE } = await import("./agentServerRoleRequired");

describe("agentServerRoleRequiredBody", () => {
  beforeEach(() => getActorServerRoleInServer.mockReset());

  it("names both roles when a higher server role is needed, in the step only", async () => {
    getActorServerRoleInServer.mockResolvedValue("member");
    const body = await agentServerRoleRequiredBody({
      serverId: "s1",
      agentId: "a1",
      capabilities: ["editServerSettings"],
      action: "change this server's profile",
    });
    expect(getActorServerRoleInServer).toHaveBeenCalledWith("s1", "agent", "a1");
    expect(body).toEqual({
      error: "Your role on this server doesn't let you change this server's profile.",
      code: AGENT_SERVER_ROLE_REQUIRED_CODE,
      suggestedNextAction:
        "To change this server's profile you need the admin role on this server; your role is member. Ask a server owner or admin to do it, or to change your role.",
    });
  });

  it("takes the lowest role across alternative capabilities", async () => {
    getActorServerRoleInServer.mockResolvedValue("guest");
    const body = await agentServerRoleRequiredBody({
      serverId: "s1",
      agentId: "a1",
      capabilities: ["editChannelMetadata", "createPublicChannels"],
      action: "change this channel",
    });
    expect(body.suggestedNextAction).toBe(
      "To change this channel you need the member role on this server; your role is guest. Ask a server owner or admin to do it, or to change your role.",
    );
  });

  it("does not ask for a role change when the server role is already high enough", async () => {
    // A member may add channel members, but only in channels it is already in.
    getActorServerRoleInServer.mockResolvedValue("member");
    const body = await agentServerRoleRequiredBody({
      serverId: "s1",
      agentId: "a1",
      capabilities: ["addChannelMembers"],
      action: "add members to this channel",
    });
    expect(body.suggestedNextAction).toBe(
      "Your role on this server or channel does not allow you to add members to this channel (your role is member). Ask a server owner or admin to do it.",
    );
    expect(body.error).toBe("Your role on this server doesn't let you add members to this channel.");
  });

  it("says so when the agent is not a server member", async () => {
    getActorServerRoleInServer.mockResolvedValue(null);
    const body = await agentServerRoleRequiredBody({
      serverId: "s1",
      agentId: "a1",
      capabilities: ["createPublicChannels"],
      action: "create channels",
    });
    expect(body.error).toBe("You aren't a member of this server, so you can't create channels.");
    expect(body.suggestedNextAction).toContain("you are not a member of this server");
  });

  it("on a joint channel names the host server's managers, whatever the role here", async () => {
    // No role on another server allows archive/edit/remove on a joint channel,
    // so "ask a server owner or admin" would point at the wrong server.
    for (const role of ["admin", "member"] as const) {
      getActorServerRoleInServer.mockResolvedValue(role);
      const body = await agentServerRoleRequiredBody({
        serverId: "s1",
        agentId: "a1",
        capabilities: ["archiveChannels"],
        action: "archive this channel",
        jointChannel: "shared-ops",
      });
      expect(body.code).toBe(AGENT_SERVER_ROLE_REQUIRED_CODE);
      expect(body.error).toBe("On a joint channel only the host server's owners and admins, and this channel's admins, can archive this channel.");
      expect(body.suggestedNextAction).toBe(
        "On a joint channel only the host server's owners and admins, and this channel's admins, can archive this channel; ask one of them to do it in #shared-ops.",
      );
    }
  });
});
