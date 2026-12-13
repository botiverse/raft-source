import assert from "node:assert/strict";
import { IM_BRIDGE_PROVIDER_USER_CAPABILITIES } from "@botiverse/raft-shared";

import { imBridgeLinkDisplay, imBridgeWaitingDisplay } from "../im-bridges/imBridgeLinkDisplay";
import { imBridgeCapabilityRows, imBridgeProviderDefinition } from "../im-bridges/imBridgeProviderDefinitions";

// v3 design §1.6 and §7 (Kirby 1e17a477, ec102725; AppFather bfae94ef, c651a785; peng 278673bf).

test("a syncing link shows no badge, reason or step, whatever its stored reason says (link.status wins)", () => {
  const display = imBridgeLinkDisplay({ provider: "slack", status: "syncing", reason: "preflight_audience" }, { pausable: false });
  assert.deepEqual(display, { badge: null, reasonId: null, action: null, needsManager: false });
});

test("waiting codes fall into the five groups; an unknown code is group 1 (try again)", () => {
  const cases: Array<[string | null, number, string]> = [
    ["authorization_unverified", 1, "retry"],
    ["membership_unverified", 1, "retry"],
    ["pair_check_rate_limited", 1, "retry"],
    ["a_code_added_later", 1, "retry"],
    ["provider_needs_attention", 2, "openConnection"],
    ["preflight_oauth", 2, "openConnection"],
    ["callback_unverified", 2, "openConnection"],
    ["feishu_group_msg_statement_required", 2, "openConnection"],
    ["preflight_audience", 3, "retry"],
    ["bot_not_in_chat", 3, "enable"],
    ["external", 4, "change"],
    ["channel_unavailable", 4, "disconnect"],
    ["preflight_pending", 5, "enable"],
    ["provisioning_preflight_pending", 5, "enable"],
    ["provisioning_preflight_passed", 5, "enable"],
    [null, 5, "enable"],
  ];
  for (const [code, group, action] of cases) {
    const display = imBridgeWaitingDisplay(code);
    assert.equal(display.group, group, String(code));
    assert.equal(display.action, action, String(code));
  }
  // Group 5 shows no reason: the row's own Enable is the step (preflight_pending keeps it: AppFather bfae94ef).
  assert.equal(imBridgeWaitingDisplay("provisioning_preflight_pending").reasonId, null);
  assert.equal(imBridgeWaitingDisplay("a_code_added_later").reasonId, "settings.imBridges.reason.tryAgain");
});

test("a pending link is Waiting to enable, in the warning colour, with its group's step", () => {
  const display = imBridgeLinkDisplay({ provider: "feishu", status: "pending", reason: "provisioning_preflight_pending" }, { pausable: true });
  assert.deepEqual(display.badge, { labelId: "settings.imBridges.link.pending", variant: "warning" });
  assert.equal(display.action, "enable");
  assert.equal(display.needsManager, true);
});

test("pauses are coloured by reason: an owner's pause is grey with no step, the IM side's are warnings with a step", () => {
  const manager = imBridgeLinkDisplay({ provider: "feishu", status: "paused", reason: "manager_paused" }, { pausable: true });
  assert.deepEqual(manager.badge, { labelId: "settings.imBridges.link.paused", variant: "muted" });
  assert.equal(manager.action, null);
  assert.equal(manager.needsManager, false);

  const botRemoved = imBridgeLinkDisplay({ provider: "feishu", status: "paused", reason: "provider_bot_removed" }, { pausable: true });
  assert.equal(botRemoved.badge?.variant, "warning");
  assert.equal(botRemoved.reasonId, "settings.imBridges.reason.feishuBotRemoved");
  assert.equal(botRemoved.action, "resume");

  const disbanded = imBridgeLinkDisplay({ provider: "feishu", status: "paused", reason: "provider_channel_deleted" }, { pausable: true });
  assert.equal(disbanded.reasonId, "settings.imBridges.reason.feishuGroupDisbanded");
  assert.equal(disbanded.action, "change");

  const external = imBridgeLinkDisplay({ provider: "feishu", status: "paused", reason: "provider_conversation_external" }, { pausable: true });
  assert.equal(external.action, "change");

  const revoked = imBridgeLinkDisplay({ provider: "slack", status: "paused", reason: "provider_tokens_revoked" }, { pausable: false });
  assert.equal(revoked.reasonId, "settings.imBridges.reason.connectionNeedsAttention");
  assert.equal(revoked.action, "openConnection");
});

test("Slack resumes by itself once the app is back, and offers no Resume (capabilities.pausable is false)", () => {
  const slack = imBridgeLinkDisplay({ provider: "slack", status: "paused", reason: "provider_bot_removed" }, { pausable: false });
  assert.equal(slack.reasonId, "settings.imBridges.reason.slackAppRemoved");
  assert.equal(slack.action, "openConnection");
  const archived = imBridgeLinkDisplay({ provider: "slack", status: "paused", reason: "provider_channel_archived" }, { pausable: false });
  assert.equal(archived.reasonId, "settings.imBridges.reason.slackChannelArchived");
});

test("any other pause reason: warning, no reason text, Resume where one link pauses, else the connection", () => {
  const feishu = imBridgeLinkDisplay({ provider: "feishu", status: "paused", reason: "operator_paused" }, { pausable: true });
  assert.deepEqual(feishu, { badge: { labelId: "settings.imBridges.link.paused", variant: "warning" }, reasonId: null, action: "resume", needsManager: true });
  const slack = imBridgeLinkDisplay({ provider: "slack", status: "paused", reason: "privacy_changed_reconfirmation_required" }, { pausable: false });
  assert.equal(slack.action, "openConnection");
  assert.equal(slack.reasonId, null);
});

test("a stuck link is Sync blocked and opens its connection", () => {
  const display = imBridgeLinkDisplay({ provider: "feishu", status: "stuck", reason: null }, { pausable: true });
  assert.deepEqual(display.badge, { labelId: "settings.imBridges.link.stuck", variant: "warning" });
  assert.equal(display.action, "openConnection");
});

test("What syncs has the API's six rows and the web's three, with — where a direction doesn't apply", () => {
  const rows = imBridgeCapabilityRows(imBridgeProviderDefinition("feishu"), IM_BRIDGE_PROVIDER_USER_CAPABILITIES.feishu);
  assert.deepEqual(rows.map((row) => row.key), ["text", "threads", "mentions", "files", "reactions", "edits", "deletes", "cardUpdates", "senderAvatars"]);
  const cards = rows.find((row) => row.key === "cardUpdates")!;
  assert.equal(cards.toIm, false);
  assert.equal(cards.fromIm, null);
  const files = rows.find((row) => row.key === "files")!;
  assert.deepEqual([files.toIm, files.fromIm], [true, false]);
});
