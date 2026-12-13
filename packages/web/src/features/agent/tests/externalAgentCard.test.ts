// The external agent dialog opened from an agent:create_external card (#raft-architecture:#63): what it sends may
// only tighten the card (the server refuses anything else); the Computer line (ruling 3) goes unless the proposer is
// known to be external (Tenny cd557273); a cancel's refusals read in the person's words.
import assert from "node:assert/strict";
import type { AgentCreateExternalAction } from "@botiverse/raft-shared";
import { externalAgentCardDefaults, externalAgentConfirmBody, externalAgentConfirmRefusalText, externalAgentLoginCancelErrorText, proposerKnownExternal } from "../externalAgentCard";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const card = (over: Partial<AgentCreateExternalAction> = {}): AgentCreateExternalAction => ({
  type: "agent:create_external", name: "@deploy-bot", description: "Ships releases", runBy: "proposer", channels: [A, B.toUpperCase()], ...over,
});

test("the dialog opens with the card's choices: no @, runBy proposer by default, channel ids lowercased and once", () => {
  assert.deepEqual(externalAgentCardDefaults(card({ runBy: undefined as never, channels: [A, A.toUpperCase(), B] })), {
    name: "deploy-bot", description: "Ships releases", runBy: "proposer", channelIds: [A, B],
  });
});

test("the confirm body: edited name and description, the ticked card channels in the card's order", () => {
  const body = externalAgentConfirmBody(card(), { name: " @release-bot ", description: "  ", runBy: "proposer", channelIds: new Set([B, A]) }, 3);
  assert.deepEqual(body, { expectedConfirmationVersion: 3, name: "release-bot", runBy: "proposer", channelIds: [A, B] });
});

test("the confirm body only tightens: a dropped channel stays out, a channel not on the card is never sent", () => {
  const body = externalAgentConfirmBody(card(), { name: "x", description: "d", runBy: "proposer", channelIds: new Set([A, "cccccccc-cccc-4ccc-8ccc-cccccccccccc"]) }, 0);
  assert.deepEqual(body.channelIds, [A]);
});

test("runBy only goes towards a person signing it in: a card that asks for a person never sends proposer", () => {
  assert.equal(externalAgentConfirmBody(card(), { name: "x", description: "", runBy: "human", channelIds: new Set() }, 0).runBy, "human");
  assert.equal(externalAgentConfirmBody(card({ runBy: "human" }), { name: "x", description: "", runBy: "proposer", channelIds: new Set() }, 0).runBy, "human");
});

test("the Computer line is left out only for a proposer known to be external (an unknown one keeps it)", () => {
  assert.equal(proposerKnownExternal({ runtime: "claude", external: false }), false);
  assert.equal(proposerKnownExternal({ runtime: "external", external: true }), true);
  assert.equal(proposerKnownExternal({ runtime: "external" }), true);
  assert.equal(proposerKnownExternal(null), false);
  assert.equal(proposerKnownExternal(undefined), false);
});

test("the confirm route's refusals a person can act on read in their words; any other keeps the server's text", () => {
  const err = (data: unknown) => ({ response: { data } });
  assert.equal(externalAgentConfirmRefusalText(err({ code: "PROPOSER_GONE" })), "agent.externalCard.confirmError.proposerGone");
  assert.equal(externalAgentConfirmRefusalText(err({ code: "agent_name_taken" })), "agent.externalCard.confirmError.nameTaken");
  assert.equal(externalAgentConfirmRefusalText(err({ code: "AGENT_LIMIT", capacityLimit: { limit: 3 } })), "agent.externalCard.confirmError.noSeat");
  assert.equal(externalAgentConfirmRefusalText(err({ code: "INVALID_NAME" })), "agent.externalCard.confirmError.invalidName");
  assert.equal(externalAgentConfirmRefusalText(err({ code: "NAME_TAKEN" })), "agent.externalCard.confirmError.nameTaken");
  assert.equal(externalAgentConfirmRefusalText(err({ code: "NAME_CONFUSABLE" })), "agent.externalCard.confirmError.nameConfusable");
  assert.equal(externalAgentConfirmRefusalText(err({ code: "SOMETHING_NEW" })), null);
  assert.equal(externalAgentConfirmRefusalText(new Error("network")), null);
});

test("a cancel's refusals read in the person's words; anything else says it failed", () => {
  const err = (code: unknown) => ({ response: { data: { code } } });
  assert.equal(externalAgentLoginCancelErrorText(err("handoff_not_found")), "agent.externalCard.cancelLogin.notFound");
  assert.equal(externalAgentLoginCancelErrorText(err("handoff_claimed")), "agent.externalCard.cancelLogin.claimed");
  assert.equal(externalAgentLoginCancelErrorText(err("handoff_expired")), "agent.externalCard.cancelLogin.expired");
  assert.equal(externalAgentLoginCancelErrorText(err("toString")), "agent.externalCard.cancelLogin.failed");
  assert.equal(externalAgentLoginCancelErrorText(new Error("network")), "agent.externalCard.cancelLogin.failed");
});
