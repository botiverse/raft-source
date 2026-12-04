import { describe, expect, it } from "vitest";
import { defaultSendPromptAgent, orderSendPromptAgents, sendPromptRecipients } from "../sendPromptAgents";

const agent = (id: string, serverRole: string | null = "member", extra: Record<string, unknown> = {}) => ({ id, serverRole, deletedAt: null, ...extra });

describe("send prompt agent pick", () => {
  const all = [agent("a"), agent("b", "admin"), agent("c"), agent("cindy")];

  it("suggests the official onboarding agent first", () => {
    expect(defaultSendPromptAgent(all, "cindy", ["b", "a"])).toMatchObject({ agent: { id: "cindy" }, kind: "official_onboarding" });
  });
  it("then the admin agent DM'd most recently", () => {
    expect(defaultSendPromptAgent(all, null, ["a", "b"])).toMatchObject({ agent: { id: "b" }, kind: "recent_admin" });
  });
  it("then the agent DM'd most recently", () => {
    expect(defaultSendPromptAgent(all, "gone", ["c", "a"])).toMatchObject({ agent: { id: "c" }, kind: "recent_member" });
  });
  it("then the first agent, else none", () => {
    expect(defaultSendPromptAgent(all, null, [])).toMatchObject({ agent: { id: "a" }, kind: "first_agent" });
    expect(defaultSendPromptAgent([], null, [])).toEqual({ agent: null, kind: "none" });
  });
  it("leaves out deleted agents, bench services and other people's assistants", () => {
    const list = [agent("a", null, { deletedAt: "x" }), agent("b", null, { raftbenchService: true }), agent("c", null, { assistantOwnerUserId: "u2" }), agent("d", null, { assistantOwnerUserId: "u1" }), agent("e")];
    expect(sendPromptRecipients(list, "u1").map((x) => x.id)).toEqual(["d", "e"]);
  });
  it("lists the suggested agent first, then the ones DM'd most recently, then the rest as listed", () => {
    expect(orderSendPromptAgents(all, "cindy", ["c", "b"]).map((x) => x.id)).toEqual(["cindy", "c", "b", "a"]);
    expect(orderSendPromptAgents(all, "b", ["b", "c"]).map((x) => x.id)).toEqual(["b", "c", "a", "cindy"]);
    expect(orderSendPromptAgents(all, null, []).map((x) => x.id)).toEqual(["a", "b", "c", "cindy"]);
  });
});
