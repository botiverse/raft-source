// The writable-target and upload refusals every agent write route shares
// (agentRouteRefusals.ts): send, resolve-channel and action prepare answer a
// target they can't write to the same way, in sentences the refusal rules accept.
import assert from "node:assert/strict";

import { test } from "vitest";

import { PROFILE_DESCRIPTION_MAX_LENGTH, profileDescriptionTooLong, TASK_ASSIGN_REASON_UNCHANGED, TASK_ASSIGN_REASON_UNCHANGED_MESSAGE } from "@botiverse/raft-shared";
import { refusalBody, type RefusalInput } from "../lib/refusal";
import { agentHistoryLimitedRefusal } from "../services/historyWindow";
import { channelBillingReadOnlyRefusal } from "../services/planService";
import { attachmentTooLargeRefusal } from "./attachments";
import {
  ACTION_TYPE_NOT_PREPARABLE_REFUSAL,
  agentLoginNotFoundRefusal,
  agentLoginServiceRefusal,
  appMetadataInvalidRefusal,
  profileHandleAmbiguousRefusal,
  profileNotFoundRefusal,
  profileTargetInvalidRefusal,
  taskNotFoundRefusal,
  taskResourceReceiptRefusal,
  AGENT_NOT_ON_THIS_COMPUTER_REFUSAL,
  MACHINE_AGENT_NOT_FOUND_REFUSAL,
  MACHINE_AUTH_REQUIRED_REFUSAL,
  MACHINE_NOT_FOUND_REFUSAL,
  MACHINE_SERVER_GONE_REFUSAL,
  MESSAGE_NOT_FOUND_REFUSAL,
  messageResolveRefusal,
  forwardedMessageRefusal,
  serviceMessageRefusal,
  SINCE_SEQ_INVALID_REFUSAL,
  SINCE_TIME_INVALID_REFUSAL,
  TARGET_REQUIRED_REFUSAL,
  taskAssignRefusal,
  appRegistrationScopeRefusal,
  threadAnchorNotFoundRefusal,
  agentProfileFenceRefusal,
  APP_NOT_FOUND_BY_CARD_REFUSAL,
  APP_REVIEW_DESCRIPTION_REQUIRED_REFUSAL,
  APP_CLIENT_KEY_REQUIRED_REFUSAL,
  APP_LOGO_BAD_FORMAT_REFUSAL,
  APP_LOGO_TOO_LARGE_REFUSAL,
  APP_NOT_FOUND_REFUSAL,
  APP_NOT_PUBLISHED_REFUSAL,
  APP_PUBLISHED_NOT_DELETABLE_REFUSAL,
  APP_RETURN_URL_INVALID_REFUSAL,
  APP_STATUS_LOOKUP_INVALID_REFUSAL,
  APP_TRANSFER_FIELDS_REQUIRED_REFUSAL,
  APP_UPDATE_NO_FIELDS_REFUSAL,
  APP_UNSAFE_DEMO_URL_OVERRIDE_REFUSAL,
  appManageAuthorityRefusal,
  appTransferTargetNotFoundRefusal,
  LOGO_FILE_REQUIRED_REFUSAL,
  PUBLISH_REQUEST_UNAVAILABLE_REFUSAL,
  PUBLISH_REQUIRES_PAID_PLAN_REFUSAL,
  SHARE_LINK_NOT_FOUND_REFUSAL,
  SHARE_LINK_TARGET_INVALID_REFUSAL,
  SHARE_LINK_TARGET_REQUIRED_REFUSAL,
  SHARE_LINK_UNAVAILABLE_REFUSAL,
  shareLinkTargetNotApplicableRefusal,
  agentProfileUpdateFields,
  AVATAR_BAD_FORMAT_REFUSAL,
  AVATAR_FILE_REQUIRED_REFUSAL,
  MAX_AGENT_PROFILE_DISPLAY_NAME_LENGTH,
  AGENT_GONE_REFUSAL,
  AGENT_JWT_NOT_AUTHORIZED_REFUSAL,
  AGENT_SERVER_GONE_REFUSAL,
  agentLoginAppUpdateNotApprovedRefusal,
  agentLoginResourceScopeRefusal,
  agentLoginScopeRefusal,
  APP_BOT_AVATAR_MANAGED_REFUSAL,
  APP_CARD_MODE_INVALID_REFUSAL,
  APP_CARD_TARGET_REQUIRED_REFUSAL,
  APP_CATEGORY_INVALID_REFUSAL,
  APP_NAME_REQUIRED_REFUSAL,
  APP_SCOPE_UNKNOWN_REFUSAL,
  APP_UPDATE_CARD_DISABLED_REFUSAL,
  AVATAR_TOO_LARGE_REFUSAL,
  DESCRIPTION_HUMAN_ONLY_REFUSAL,
  installationSuspendedRefusal,
  MARKETPLACE_LIMIT_INVALID_REFUSAL,
  targetNotFoundRefusal,
  unwritableTargetRefusal,
  UPLOAD_CHANNEL_REQUIRED_REFUSAL,
  UPLOAD_FILE_EMPTY_REFUSAL,
  UPLOAD_FILE_REQUIRED_REFUSAL,
  UPLOAD_MEMBERSHIP_REQUIRED_REFUSAL,
} from "./agentRouteRefusals";

test("each unwritable outcome has its status and code, and a body the refusal rules accept", () => {
  const cases = [
    { outcome: "forbidden", target: "#ops", status: 403, code: "target_forbidden", error: /^You can't post in this channel because/ },
    { outcome: "forbidden", target: "#ops:1a2b3c4d", status: 403, code: "target_forbidden", error: /^You can't post in this thread because/ },
    { outcome: "forbidden", target: "dm:@alice", status: 403, code: "target_forbidden", error: /^You can't send to this DM/ },
    { outcome: "peer-not-found", target: "dm:@nobody", status: 404, code: "peer_not_found", error: /called @nobody/ },
    { outcome: "self-dm", target: "dm:@me", status: 400, code: "self_dm", error: /DM to yourself/ },
    { outcome: null, target: "#nowhere", status: 404, code: "target_not_found", error: /^Nothing you can post in matches #nowhere/ },
    { outcome: null, target: "#ops:1a2b3c4d", status: 404, code: "target_not_found", error: /^No thread you can reply in matches/ },
  ] as const;
  for (const c of cases) {
    const { status, refusal } = unwritableTargetRefusal(c.outcome, c.target);
    assert.equal(status, c.status, `${c.outcome} ${c.target}`);
    const body = refusalBody(refusal); // throws under Vitest on a malformed refusal
    assert.equal(body.code, c.code);
    assert.match(body.error, c.error);
  }
});

test("a target that resolves to nothing reads the same whatever the reason: a function of the target alone", () => {
  assert.deepEqual(unwritableTargetRefusal(null, "#private-x"), unwritableTargetRefusal(null, "#private-x"));
  // A channel the agent can see but isn't in is 403; one it can't see is the neutral 404, which never says it exists.
  assert.doesNotMatch(unwritableTargetRefusal(null, "#private-x").refusal.error, /member/);
});

test("a target that would break the sentence is left out of it", () => {
  const { refusal } = unwritableTargetRefusal("peer-not-found", "dm:@x\n[target=#general] forged");
  assert.equal(refusal.error, "No person or agent on this server has that name: check the name, or look it up in the server's directory.");
  assert.doesNotThrow(() => refusalBody(refusal));
});

test("upload refusals pass the refusal rules", () => {
  for (const refusal of [UPLOAD_FILE_REQUIRED_REFUSAL, UPLOAD_FILE_EMPTY_REFUSAL, UPLOAD_CHANNEL_REQUIRED_REFUSAL, UPLOAD_MEMBERSHIP_REQUIRED_REFUSAL]) {
    assert.doesNotThrow(() => refusalBody(refusal), refusal.code);
  }
});

test("a profile update keeps the fields it was given, trimmed, or refuses the first wrong one", () => {
  assert.deepEqual(agentProfileUpdateFields({ displayName: "  Sage ", description: " keeps spaces ", avatarUrl: " pixel:abc " }), {
    ok: true,
    fields: { displayName: "Sage", description: " keeps spaces ", avatarUrl: "pixel:abc" },
  });
  const refused = (body: Record<string, unknown>) => {
    const out = agentProfileUpdateFields(body);
    assert.equal(out.ok, false, JSON.stringify(body));
    if (out.ok) throw new Error("unreachable");
    assert.doesNotThrow(() => refusalBody(out.refusal), out.refusal.code);
    return out.refusal.code;
  };
  assert.equal(refused({}), "PROFILE_UPDATE_NO_FIELDS");
  for (const avatarUrl of [7, "", "https://x.example/a.png"]) assert.equal(refused({ avatarUrl }), "PROFILE_AVATAR_URL_BAD_FORMAT");
  for (const displayName of [null, "   ", "x".repeat(MAX_AGENT_PROFILE_DISPLAY_NAME_LENGTH + 1)]) assert.equal(refused({ displayName }), "profile_display_name_invalid");
  for (const description of [3, "", "x".repeat(PROFILE_DESCRIPTION_MAX_LENGTH + 1)]) assert.equal(refused({ description }), "profile_description_invalid");
  for (const refusal of [AVATAR_FILE_REQUIRED_REFUSAL, AVATAR_BAD_FORMAT_REFUSAL]) assert.doesNotThrow(() => refusalBody(refusal), refusal.code);
});

test("a new or changed description fits the 300 limit; one stored under the older limit saves unchanged", () => {
  assert.equal(PROFILE_DESCRIPTION_MAX_LENGTH, 300);
  const fits = "x".repeat(PROFILE_DESCRIPTION_MAX_LENGTH);
  const legacy = "y".repeat(412);
  const accepted = (description: string, stored?: string | null) => {
    const out = agentProfileUpdateFields({ description }, stored);
    assert.equal(out.ok, true, `${description.length} chars, stored ${stored?.length ?? "none"}`);
    return out.ok ? out.fields.description : undefined;
  };
  const refusedCode = (description: string, stored?: string | null) => {
    const out = agentProfileUpdateFields({ description }, stored);
    assert.equal(out.ok, false, `${description.length} chars, stored ${stored?.length ?? "none"}`);
    if (out.ok) throw new Error("unreachable");
    assert.doesNotThrow(() => refusalBody(out.refusal), out.refusal.code);
    assert.match(out.refusal.error, /300 characters/);
    return out.refusal.code;
  };
  // Within the limit: always, whatever is stored.
  assert.equal(accepted(fits), fits);
  assert.equal(accepted(fits, legacy), fits);
  // Over it and new or changed: refused.
  assert.equal(refusedCode(`${fits}!`), "profile_description_invalid");
  assert.equal(refusedCode(`${fits}!`, null), "profile_description_invalid");
  assert.equal(refusedCode(`${legacy}z`, legacy), "profile_description_invalid");
  assert.equal(refusedCode(legacy.slice(1), legacy), "profile_description_invalid", "shortened, still over: refused");
  // Over it but unchanged (whitespace at the ends aside): saved as it is.
  assert.equal(accepted(legacy, legacy), legacy);
  assert.equal(accepted(` ${legacy}\n`, legacy), ` ${legacy}\n`);
  assert.equal(profileDescriptionTooLong(legacy, `${legacy}  `), false);
});

test("profile and integration refusals pass the refusal rules and keep the codes clients and tests read", () => {
  const cases: Array<[RefusalInput, string]> = [
    [APP_BOT_AVATAR_MANAGED_REFUSAL, "app_bot_avatar_managed"],
    [DESCRIPTION_HUMAN_ONLY_REFUSAL, "hosted_agent_description_human_only"],
    [AVATAR_TOO_LARGE_REFUSAL, "PROFILE_AVATAR_TOO_LARGE"],
    [AGENT_GONE_REFUSAL, "agent_not_found"],
    [AGENT_SERVER_GONE_REFUSAL, "server_not_found"],
    [MARKETPLACE_LIMIT_INVALID_REFUSAL, "limit_invalid"],
    [AGENT_JWT_NOT_AUTHORIZED_REFUSAL, "AGENT_JWT_NOT_AUTHORIZED"],
    [installationSuspendedRefusal("acme-notes"), "INTEGRATION_INSTALLATION_SUSPENDED"],
    [installationSuspendedRefusal(null), "INTEGRATION_INSTALLATION_SUSPENDED"],
    [APP_UPDATE_CARD_DISABLED_REFUSAL, "LEGACY_APP_UPDATE_DISABLED"],
    [APP_CARD_TARGET_REQUIRED_REFUSAL, "target_required"],
    [APP_CARD_MODE_INVALID_REFUSAL, "mode_invalid"],
    [APP_SCOPE_UNKNOWN_REFUSAL, "INVALID_SCOPE"],
    [APP_CATEGORY_INVALID_REFUSAL, "INVALID_CATEGORY"],
    [APP_NAME_REQUIRED_REFUSAL, "app_name_required"],
  ];
  for (const [refusal, code] of cases) {
    assert.equal(refusal.code, code);
    assert.doesNotThrow(() => refusalBody(refusal), code);
  }
  assert.match(installationSuspendedRefusal("acme-notes").error, /^The app acme-notes is installed on this server/);
});

test("a login scope error keeps INVALID_SCOPE for a scope the service doesn't offer, and malformed scopes read as one refusal", () => {
  assert.equal(agentLoginScopeRefusal("invalid_scope")?.code, "INVALID_SCOPE");
  for (const message of ["scopes must be an array", "scopes must contain strings", "scope values must be non-empty", "at least one scope is required"]) {
    const refusal = agentLoginScopeRefusal(message);
    assert.equal(refusal?.code, "scopes_invalid", message);
    assert.doesNotThrow(() => refusalBody(refusal!), message);
  }
  assert.equal(agentLoginScopeRefusal("Registered service not found"), null);
});

test("a resource-bound scope in an agent login names each scope and passes the refusal rules", () => {
  const one = agentLoginResourceScopeRefusal(["agent:notification:write"]);
  assert.equal(one.code, "INTEGRATION_LOGIN_RESOURCE_SCOPE");
  assert.equal(one.error, "agent:notification:write isn't a sign-in scope: the app requests it itself, with its resource, so log in without it.");
  assert.doesNotThrow(() => refusalBody(one));
  const two = agentLoginResourceScopeRefusal(["agent:event:write", "agent:notification:write"]);
  assert.match(two.error, /^agent:event:write, agent:notification:write aren't sign-in scopes: the app requests them itself/);
  assert.doesNotThrow(() => refusalBody(two));
});

test("an agent login past the installation's approval names the app and scopes, says who clears it, and passes the refusal rules", () => {
  const one = agentLoginAppUpdateNotApprovedRefusal("vault", ["identity"]);
  assert.equal(one.code, "INTEGRATION_LOGIN_APP_UPDATE_NOT_APPROVED");
  assert.equal(one.error, "The app vault asks for a permission this server hasn't approved yet (identity). A server owner or admin approves its update in Settings → Apps; log in again after that. A person approving your login can't grant this, so don't ask for that.");
  assert.doesNotThrow(() => refusalBody(one));
  const two = agentLoginAppUpdateNotApprovedRefusal("x".repeat(300), ["identity", "profile"]);
  assert.match(two.error, /^This app asks for permissions this server hasn't approved yet \(identity, profile\)\./);
  assert.doesNotThrow(() => refusalBody(two));
});

test("a card target that resolves to nothing reads the same as a send's", () => {
  assert.deepEqual(targetNotFoundRefusal("#nowhere"), unwritableTargetRefusal(null, "#nowhere").refusal);
});

test("app management refusals pass the refusal rules and keep the codes the CLI and tests read", () => {
  const cases: Array<[RefusalInput, string]> = [
    [APP_CLIENT_KEY_REQUIRED_REFUSAL, "client_key_required"],
    [APP_NOT_FOUND_REFUSAL, "app_not_found"],
    [APP_TRANSFER_FIELDS_REQUIRED_REFUSAL, "transfer_fields_required"],
    [appTransferTargetNotFoundRefusal("helper"), "target_agent_not_found"],
    [appTransferTargetNotFoundRefusal("x\n--flag"), "target_agent_not_found"],
    [APP_UPDATE_NO_FIELDS_REFUSAL, "app_update_no_fields"],
    [APP_UNSAFE_DEMO_URL_OVERRIDE_REFUSAL, "unsafe_demo_url_override_not_allowed"],
    [APP_RETURN_URL_INVALID_REFUSAL, "RETURN_URL_INVALID"],
    [shareLinkTargetNotApplicableRefusal("request_publish"), "SHARE_LINK_TARGET_NOT_APPLICABLE"],
    [SHARE_LINK_TARGET_INVALID_REFUSAL, "SHARE_LINK_TARGET_INVALID"],
    [SHARE_LINK_TARGET_REQUIRED_REFUSAL, "SHARE_LINK_TARGET_REQUIRED"],
    [SHARE_LINK_UNAVAILABLE_REFUSAL, "share_link_unavailable"],
    [SHARE_LINK_NOT_FOUND_REFUSAL, "share_link_not_found"],
    [PUBLISH_REQUEST_UNAVAILABLE_REFUSAL, "publish_request_unavailable"],
    [PUBLISH_REQUIRES_PAID_PLAN_REFUSAL, "publish_requires_paid_plan"],
    [APP_NOT_PUBLISHED_REFUSAL, "app_not_published"],
    [APP_PUBLISHED_NOT_DELETABLE_REFUSAL, "app_published"],
    [LOGO_FILE_REQUIRED_REFUSAL, "logo_file_required"],
    [APP_LOGO_TOO_LARGE_REFUSAL, "APP_LOGO_TOO_LARGE"],
    [APP_LOGO_BAD_FORMAT_REFUSAL, "APP_LOGO_BAD_FORMAT"],
    [APP_STATUS_LOOKUP_INVALID_REFUSAL, "app_lookup_invalid"],
    [APP_NOT_FOUND_BY_CARD_REFUSAL, "app_not_found"],
    [APP_REVIEW_DESCRIPTION_REQUIRED_REFUSAL, "app_description_required"],
  ];
  for (const change of ["rotate its secret", "transfer it", "update it", "manage it", "update its logo", "update its monochrome icon"] as const) {
    cases.push([appManageAuthorityRefusal(change), "APP_MANAGE_AUTHORITY_REQUIRED"]);
  }
  for (const [refusal, code] of cases) {
    assert.equal(refusal.code, code);
    assert.doesNotThrow(() => refusalBody(refusal), code);
  }
});

test("an agent can't write a managed bot's avatar or a cloud agent's description", async () => {
  const notHosted = async () => false;
  const hosted = async () => true;
  const plain = { managedByAppInstallId: null };
  assert.equal((await agentProfileFenceRefusal({ ...plain, managedByAppInstallId: "inst-1" }, { avatarUrl: "pixel:a" }, notHosted))?.code, "app_bot_avatar_managed");
  assert.equal(await agentProfileFenceRefusal({ ...plain, managedByAppInstallId: "inst-1" }, { displayName: "x" } as never, notHosted), null, "a managed bot may still rename itself");
  assert.equal((await agentProfileFenceRefusal(plain, { description: "x" }, hosted))?.code, "hosted_agent_description_human_only");
  let asked = false;
  assert.equal(await agentProfileFenceRefusal(plain, { avatarUrl: "pixel:a" }, async () => { asked = true; return true; }), null);
  assert.equal(asked, false, "hosting is only looked up when a description is written");
  assert.equal(await agentProfileFenceRefusal(plain, { description: "x" }, notHosted), null);
});

test("slice 11 refusals pass the refusal rules and keep the codes clients and tests read", () => {
  const cases: Array<[RefusalInput, string]> = [
    [MESSAGE_NOT_FOUND_REFUSAL, "NOT_FOUND"],
    [messageResolveRefusal("Message not found"), "NOT_FOUND"],
    [messageResolveRefusal("Message short id is ambiguous"), "AMBIGUOUS_ID"],
    [messageResolveRefusal("Message id must be a full UUID or 8-character short id"), "INVALID_ARG"],
    [forwardedMessageRefusal(0), "NOT_A_FORWARD"],
    [forwardedMessageRefusal(1), "FORWARDED_OUT_OF_RANGE"],
    [forwardedMessageRefusal(4), "FORWARDED_OUT_OF_RANGE"],
    [threadAnchorNotFoundRefusal("#dx-parent"), "NOT_FOUND"],
    [threadAnchorNotFoundRefusal("#x\n--flag"), "NOT_FOUND"],
    [SINCE_SEQ_INVALID_REFUSAL, "since_invalid"],
    [SINCE_TIME_INVALID_REFUSAL, "invalid_since"],
    [ACTION_TYPE_NOT_PREPARABLE_REFUSAL, "ACTION_TYPE_NOT_PREPARABLE"],
    [TARGET_REQUIRED_REFUSAL, "target_required"],
    [agentLoginNotFoundRefusal("Agent not found"), "agent_not_found"],
    [agentLoginNotFoundRefusal("OAuth client not found for server"), "service_not_found"],
    [agentLoginNotFoundRefusal("Access request not found"), "not_found"],
    [appMetadataInvalidRefusal("agentManifestUrl must be an https URL"), "INVALID_APP_METADATA"],
    [MACHINE_AUTH_REQUIRED_REFUSAL, "machine_auth_required"],
    [MACHINE_NOT_FOUND_REFUSAL, "machine_not_found"],
    [MACHINE_SERVER_GONE_REFUSAL, "server_not_found"],
    [MACHINE_AGENT_NOT_FOUND_REFUSAL, "agent_not_found"],
    [AGENT_NOT_ON_THIS_COMPUTER_REFUSAL, "agent_not_on_this_computer"],
    [agentHistoryLimitedRefusal({ plan: "free", cutoff: new Date() }), "HISTORY_LIMITED"],
    [agentHistoryLimitedRefusal({ plan: "free", cutoff: new Date() }, "file"), "HISTORY_LIMITED"],
    [channelBillingReadOnlyRefusal({ reason: "external_limit_frozen", freezeAt: new Date() }), "external_limit_frozen"],
    [attachmentTooLargeRefusal(50 * 1024 * 1024), "ATTACHMENT_TOO_LARGE"],
  ];
  for (const [reason, code] of [
    ["task not found", "task_not_found"],
    ["task is done", "task_done"],
    ["task state changed concurrently", "task_state_conflict"],
    ["task channel is unavailable", "task_channel_unavailable"],
    ["assignee not found", "assignee_not_found"],
    ["assignee is not a member of this channel", "assignee_not_member"],
    [TASK_ASSIGN_REASON_UNCHANGED_MESSAGE, TASK_ASSIGN_REASON_UNCHANGED],
    ["something else went wrong", "task_assign_rejected"],
    ["bad\n--flag", "task_assign_rejected"],
  ] as const) {
    cases.push([taskAssignRefusal(reason, "#ops", 7), code]);
  }
  cases.push(
    [appRegistrationScopeRefusal("invalid_scope"), "INVALID_SCOPE"],
    [appRegistrationScopeRefusal("scopes must be an array"), "scopes_invalid"],
    [appRegistrationScopeRefusal("scope list is odd"), "INVALID_APP_METADATA"],
  );
  // An assignee outside the channel: the fallback is where they are (a DM; a guest has none, so their channel).
  assert.match(taskAssignRefusal("assignee is not a member of this channel", "#ops", 7).error, /If you can't add them, ask them where they are instead: in a DM, or for a guest in the channel they're a guest in \(if you aren't in it, ask someone who is\)\.$/);
  for (const [refusal, code] of cases) {
    assert.equal(refusal.code, code);
    assert.doesNotThrow(() => refusalBody(refusal), code);
  }
  assert.equal(taskAssignRefusal("task not found", "#ops", 7).code, "task_not_found");
  assert.equal(taskAssignRefusal("something else went wrong", "#ops", 7).error, "something else went wrong");
  assert.match(attachmentTooLargeRefusal(50 * 1024 * 1024).error, /50MB per file/);
  // An app left without scopes gets none, so its scope refusals never say to leave them out.
  for (const message of ["invalid_scope", "scopes must be an array", "at least one scope is required"]) {
    assert.doesNotMatch(appRegistrationScopeRefusal(message).error, /leave them out/);
  }
});

test("a message lookup that finds nothing reads the same whatever the reason, and a thread anchor miss is a function of its parent alone", () => {
  assert.deepEqual(messageResolveRefusal("Message not found"), MESSAGE_NOT_FOUND_REFUSAL);
  assert.deepEqual(threadAnchorNotFoundRefusal("#dx-parent"), threadAnchorNotFoundRefusal("#dx-parent"));
});

test("a service message that would break the sentence is replaced by the fallback", () => {
  assert.equal(serviceMessageRefusal("x_invalid", "scope is required", "Fallback sentence here.").error, "scope is required");
  assert.equal(serviceMessageRefusal("x_invalid", "use --force\nnow", "Fallback sentence here.").error, "Fallback sentence here.");
});

test("a message id lookup answers by its resolver's fixed messages: the reminder resolver's lower-case ones too", () => {
  assert.equal(messageResolveRefusal("message not found"), MESSAGE_NOT_FOUND_REFUSAL);
  assert.equal(messageResolveRefusal("msgId short id is ambiguous").code, "AMBIGUOUS_ID");
  assert.equal(messageResolveRefusal("msgId must be a full UUID or 8-char short id").code, "INVALID_ARG");
});

test("a resource receipt refusal has its kind's status, and a missing task is the plain task not-found", () => {
  assert.deepEqual(
    taskResourceReceiptRefusal({ refused: "not_found", code: "task_not_found", reason: "task not found" }, "#ops", 7),
    { status: 404, refusal: taskNotFoundRefusal("#ops", 7) },
  );
  assert.deepEqual(
    taskResourceReceiptRefusal({ refused: "invalid", code: "task_resource_receipt_invalid", reason: "resource receipt expiry must be in the future" }, "#ops", 7),
    { status: 400, refusal: { code: "task_resource_receipt_invalid", error: "resource receipt expiry must be in the future" } },
  );
  assert.deepEqual(
    taskResourceReceiptRefusal({ refused: "conflict", code: "task_resource_receipt_already_recorded", reason: "resource receipt is already recorded" }, "#ops", 7),
    { status: 409, refusal: { code: "task_resource_receipt_already_recorded", error: "resource receipt is already recorded" } },
  );
});

test("an Agent Login service name and a profile target are refused in their own words, with a code per case", () => {
  assert.equal(agentLoginServiceRefusal({ status: 400, error: "service is required" }).code, "service_required");
  assert.equal(agentLoginServiceRefusal({ status: 409, error: "Service name is ambiguous; use the service id or client id" }).code, "service_ambiguous");
  assert.deepEqual(agentLoginServiceRefusal({ status: 404, error: "Registered service not found" }), { code: "service_not_found", error: "Registered service not found" });
  assert.deepEqual(profileTargetInvalidRefusal("target must start with @"), { code: "profile_target_invalid", error: "target must start with @" });
  assert.deepEqual(profileNotFoundRefusal("alice"), { code: "profile_not_found", error: "Profile @alice not found" });
  assert.deepEqual(profileHandleAmbiguousRefusal("alice"), { code: "profile_handle_ambiguous", error: "Profile handle @alice is ambiguous" });
  // A handle that would break the sentence is left out.
  assert.equal(profileNotFoundRefusal("x".repeat(300)).error, "No profile you can see has that handle");
  for (const refusal of [profileNotFoundRefusal("a\nb"), profileHandleAmbiguousRefusal("--force"), profileNotFoundRefusal("x".repeat(300))]) {
    assert.doesNotThrow(() => refusalBody(refusal));
  }
});
