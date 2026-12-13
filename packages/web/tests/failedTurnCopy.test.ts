import assert from "node:assert/strict";
import { createIntl, createIntlCache } from "react-intl";
import { describe, test } from "vitest";
import { FAILED_TURN_OUTSIDER_COLLAPSED_CLASS } from "@botiverse/raft-shared";
import type { AgentFailedTurnNoticeWire } from "@botiverse/raft-shared";
import { mergedMessages } from "../src/i18n/messages";
import type { Locale } from "../src/i18n/locale";
import { failedTurnHintSeparator, formatFailedTurnNotice } from "../src/components/message/failedTurnCopy";

const cache = createIntlCache();
const NOW = Date.parse("2026-12-02T10:00:00.000Z");

function intlFor(locale: Locale) {
  return createIntl({ locale, defaultLocale: "en", messages: mergedMessages(locale) }, cache);
}

function makeNotice(overrides: Partial<AgentFailedTurnNoticeWire> = {}): AgentFailedTurnNoticeWire {
  return {
    turnId: "11111111-1111-4111-8111-111111111111",
    agentId: "22222222-2222-4222-8222-222222222222",
    serverId: "33333333-3333-4333-8333-333333333333",
    channelId: "44444444-4444-4444-8444-444444444444",
    parentMessageId: null,
    failureClass: "TimeoutError",
    resetsAt: null,
    partialOutput: false,
    canRetry: true,
    canManage: false,
    managerDisplayName: "Tao",
    providerName: "Claude",
    runtimeName: "Claude Code",
    createdAt: "2026-12-02T09:59:00.000Z",
    ...overrides,
  };
}

describe("failedTurnCopy (design artifact v6)", () => {
  test("matches every failure class row in en and zh-cn", () => {
    const en = intlFor("en").formatMessage;
    const zh = intlFor("zh-cn").formatMessage;

    assert.equal(
      formatFailedTurnNotice(en, makeNotice({ failureClass: "ProviderConnectionError" }), "Niko", NOW).sentence,
      "Niko couldn't reply: couldn't reach Claude.",
    );
    assert.equal(
      formatFailedTurnNotice(zh, makeNotice({ failureClass: "ProviderConnectionError" }), "Niko", NOW).sentence,
      "Niko 没能回复：连不上 Claude。",
    );

    assert.equal(
      formatFailedTurnNotice(en, makeNotice({ failureClass: "ProviderStreamError" }), "Niko", NOW).sentence,
      "Niko couldn't reply: Claude had a problem.",
    );
    assert.equal(
      formatFailedTurnNotice(zh, makeNotice({ failureClass: "ProviderServerError" }), "Niko", NOW).sentence,
      "Niko 没能回复：Claude 那边出了问题。",
    );

    const timeout = formatFailedTurnNotice(en, makeNotice({ failureClass: "TimeoutError" }), "Niko", NOW);
    assert.equal(timeout.sentence, "Niko couldn't reply: Claude didn't answer in time.");
    assert.equal(timeout.action, "retry");
    assert.equal(timeout.actionLabel, "Retry");
    assert.equal(timeout.retryAriaLabel, "Retry Niko's reply");
    assert.equal(
      formatFailedTurnNotice(zh, makeNotice({ failureClass: "TimeoutError" }), "Niko", NOW).sentence,
      "Niko 没能回复：Claude 没有及时响应。",
    );

    assert.equal(
      formatFailedTurnNotice(en, makeNotice({ failureClass: "RateLimitError" }), "Niko", NOW).sentence,
      "Niko couldn't reply: Claude is limiting requests.",
    );
    assert.equal(
      formatFailedTurnNotice(zh, makeNotice({ failureClass: "RateLimitError" }), "Niko", NOW).sentence,
      "Niko 没能回复：Claude 正在限制请求频率。",
    );

    // quota_exhausted with known reset: member sees nothing until reset, manager sees Change model.
    const quotaReset = makeNotice({
      failureClass: "quota_exhausted",
      resetsAt: new Date(NOW + 3 * 3_600_000).toISOString(),
      canRetry: false,
      canManage: false,
    });
    const quotaMember = formatFailedTurnNotice(en, quotaReset, "Niko", NOW);
    assert.equal(quotaMember.sentence, "Niko couldn't reply: its usage is used up · back in 3h.");
    assert.equal(quotaMember.action, null);
    assert.equal(quotaMember.othersHint, null);
    assert.equal(
      formatFailedTurnNotice(zh, quotaReset, "Niko", NOW).sentence,
      "Niko 没能回复：用量已用完 · 3 小时后恢复。",
    );
    assert.equal(
      formatFailedTurnNotice(en, { ...quotaReset, canManage: true }, "Niko", NOW).action,
      "change_model",
    );

    // quota_exhausted with no reset: member sees manager hint, manager sees Change model.
    const quotaNoReset = makeNotice({
      failureClass: "quota_exhausted",
      resetsAt: null,
      canRetry: false,
      canManage: false,
      managerDisplayName: "Tao",
    });
    const qnrMember = formatFailedTurnNotice(en, quotaNoReset, "Niko", NOW);
    assert.equal(qnrMember.sentence, "Niko couldn't reply: its usage is used up.");
    assert.equal(qnrMember.othersHint, "Tao can change its model.");
    assert.equal(
      formatFailedTurnNotice(zh, quotaNoReset, "Niko", NOW).othersHint,
      "Tao 可以给它换模型。",
    );

    // AuthError
    const auth = makeNotice({
      failureClass: "AuthError",
      canRetry: false,
      canManage: false,
      runtimeName: "Claude",
    });
    const authMember = formatFailedTurnNotice(en, auth, "Niko", NOW);
    assert.equal(authMember.sentence, "Niko couldn't reply: it's signed out of Claude.");
    assert.equal(authMember.othersHint, "Tao can sign it in.");
    assert.equal(formatFailedTurnNotice(zh, auth, "Niko", NOW).sentence, "Niko 没能回复：Claude 已退出登录。");
    assert.equal(formatFailedTurnNotice(en, { ...auth, canManage: true }, "Niko", NOW).action, "sign_in");

    // BillingError
    const billing = makeNotice({ failureClass: "BillingError", canRetry: false, canManage: false });
    assert.equal(formatFailedTurnNotice(en, billing, "Niko", NOW).sentence, "Niko couldn't reply: its Claude account has a billing problem.");
    assert.equal(formatFailedTurnNotice(en, billing, "Niko", NOW).othersHint, "Tao can fix it.");
    assert.equal(formatFailedTurnNotice(zh, billing, "Niko", NOW).sentence, "Niko 没能回复：Claude 账号的付费有问题。");
    assert.equal(formatFailedTurnNotice(en, { ...billing, canManage: true }, "Niko", NOW).action, "open_settings");

    // ModelConfigError
    const model = makeNotice({ failureClass: "ModelConfigError", canRetry: false, canManage: false });
    assert.equal(formatFailedTurnNotice(en, model, "Niko", NOW).sentence, "Niko couldn't reply: its model isn't available.");
    assert.equal(formatFailedTurnNotice(en, model, "Niko", NOW).othersHint, "Tao can change its model.");
    assert.equal(formatFailedTurnNotice(en, { ...model, canManage: true }, "Niko", NOW).action, "change_model");

    // InputTooLargeError
    const tooLong = makeNotice({ failureClass: "InputTooLargeError", canRetry: false, canManage: false });
    assert.equal(formatFailedTurnNotice(en, tooLong, "Niko", NOW).sentence, "Niko couldn't reply: the conversation is too long for its model.");
    assert.equal(formatFailedTurnNotice(en, tooLong, "Niko", NOW).othersHint, "Tao can reset it.");
    assert.equal(formatFailedTurnNotice(en, { ...tooLong, canManage: true }, "Niko", NOW).action, "reset_session");

    // RuntimeError: member gets Retry; manager gets Retry · View logs.
    const runtime = makeNotice({ failureClass: "RuntimeError", canRetry: true, canManage: true });
    const rtManager = formatFailedTurnNotice(en, runtime, "Niko", NOW);
    assert.equal(rtManager.sentence, "Niko couldn't reply: something went wrong.");
    assert.equal(rtManager.action, "retry");
    assert.equal(rtManager.showViewLogs, true);
    assert.equal(formatFailedTurnNotice(en, { ...runtime, canManage: false }, "Niko", NOW).showViewLogs, false);
  });

  test("handles partialOutput, outsider collapsed class, and multi-target non-manager retry copy", () => {
    const en = intlFor("en").formatMessage;
    const zh = intlFor("zh-cn").formatMessage;

    // Partial output wording.
    const partial = formatFailedTurnNotice(en, makeNotice({ partialOutput: true }), "Niko", NOW);
    assert.equal(partial.sentence, "Niko stopped before finishing: Claude didn't answer in time.");
    assert.equal(
      formatFailedTurnNotice(zh, makeNotice({ partialOutput: true }), "Niko", NOW).sentence,
      "Niko 还没说完就停了：Claude 没有及时响应。",
    );

    // Outsider collapsed class (no action, no reset, no owner name).
    const outsider = makeNotice({
      failureClass: FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
      canRetry: false,
      canManage: false,
      managerDisplayName: null,
      providerName: null,
      runtimeName: null,
    });
    const outEn = formatFailedTurnNotice(en, outsider, "Niko", NOW);
    assert.equal(outEn.sentence, "Niko couldn't reply. Its manager can fix it.");
    assert.equal(outEn.action, null);
    assert.equal(outEn.othersHint, null);
    assert.equal(formatFailedTurnNotice(zh, outsider, "Niko", NOW).sentence, "Niko 没能回复。它的管理者可以处理。");

    // Multi-target non-manager on retryable class (canRetry: false): names manager or falls back to "Its manager".
    const multiTargetNamed = makeNotice({
      failureClass: "TimeoutError",
      canRetry: false,
      canManage: false,
      managerDisplayName: "Tao",
    });
    const mtNamed = formatFailedTurnNotice(en, multiTargetNamed, "Niko", NOW);
    assert.equal(mtNamed.action, null);
    assert.equal(mtNamed.othersHint, "Tao can retry it.");

    const multiTargetAnon = makeNotice({
      failureClass: "TimeoutError",
      canRetry: false,
      canManage: false,
      managerDisplayName: null,
      providerName: null,
    });
    const mtAnonEn = formatFailedTurnNotice(en, multiTargetAnon, "Niko", NOW);
    assert.equal(mtAnonEn.action, null);
    assert.equal(mtAnonEn.othersHint, "Its manager can retry it.");
    assert.equal(formatFailedTurnNotice(zh, multiTargetAnon, "Niko", NOW).othersHint, "它的管理者可以重试。");
  });

  test("#proj-runtime:#139 round-2 QA: custom API key AuthError offers Open settings (not Sign in), guest temporary error names provider, and Chinese sentence drops stray space after 。", () => {
    const en = intlFor("en").formatMessage;
    const zh = intlFor("zh-cn").formatMessage;

    const apiKeyMgrEn = formatFailedTurnNotice(
      en,
      makeNotice({ failureClass: "AuthError", authKind: "api_key", canRetry: false, canManage: true }),
      "ftn-fake",
      NOW,
    );
    assert.equal(apiKeyMgrEn.sentence, "ftn-fake couldn't reply: its API key was rejected.");
    assert.equal(apiKeyMgrEn.action, "open_settings");
    assert.equal(apiKeyMgrEn.actionLabel, "Open settings");

    const apiKeyMemberEn = formatFailedTurnNotice(
      en,
      makeNotice({ failureClass: "AuthError", authKind: "api_key", canRetry: false, canManage: false, managerDisplayName: "InNOut" }),
      "ftn-fake",
      NOW,
    );
    assert.equal(apiKeyMemberEn.othersHint, "InNOut can fix it.");
    assert.equal(apiKeyMemberEn.action, null);

    const apiKeyMgrZh = formatFailedTurnNotice(
      zh,
      makeNotice({ failureClass: "AuthError", authKind: "api_key", canRetry: false, canManage: true }),
      "ftn-fake",
      NOW,
    );
    assert.equal(apiKeyMgrZh.sentence, "ftn-fake 没能回复：API 密钥无效或被拒绝。");
    assert.equal(apiKeyMgrZh.action, "open_settings");
    assert.equal(apiKeyMgrZh.actionLabel, "打开设置");

    const machineMemberZh = formatFailedTurnNotice(
      zh,
      makeNotice({ failureClass: "AuthError", authKind: "machine_sign_in", canRetry: false, canManage: false, managerDisplayName: "InNOut" }),
      "ftn-auth",
      NOW,
    );
    assert.equal(
      `${machineMemberZh.sentence}${failedTurnHintSeparator(machineMemberZh.sentence)}${machineMemberZh.othersHint}`,
      "ftn-auth 没能回复：Claude Code 已退出登录。InNOut 可以帮它登录。",
    );

    const machineMemberEn = formatFailedTurnNotice(
      en,
      makeNotice({ failureClass: "AuthError", authKind: "machine_sign_in", canRetry: false, canManage: false, managerDisplayName: "InNOut" }),
      "ftn-auth",
      NOW,
    );
    assert.equal(
      `${machineMemberEn.sentence}${failedTurnHintSeparator(machineMemberEn.sentence)}${machineMemberEn.othersHint}`,
      "ftn-auth couldn't reply: it's signed out of Claude Code. InNOut can sign it in.",
    );

    const guestTemp = formatFailedTurnNotice(
      en,
      makeNotice({ failureClass: "ProviderServerError", canRetry: true, canManage: false, managerDisplayName: null, providerName: "Claude", runtimeName: null }),
      "ftn-fake",
      NOW,
    );
    assert.equal(guestTemp.sentence, "ftn-fake couldn't reply: Claude had a problem.");
    assert.equal(guestTemp.action, "retry");
  });

  test("#proj-runtime:#151 quota_exhausted auto-resume copy shows HH:MM only when flag is on and resetsAt fits within 24h TTL (weekly limits never promise auto-resume)", () => {
    const enIntl = intlFor("en");
    const zhIntl = intlFor("zh-cn");
    const fixedTime = () => "13:00";

    const eligibleFuture = makeNotice({
      failureClass: "quota_exhausted",
      createdAt: new Date(NOW).toISOString(),
      resetsAt: new Date(NOW + 3 * 3_600_000).toISOString(),
      canRetry: false,
      canManage: false,
    });
    const enAuto = formatFailedTurnNotice(enIntl.formatMessage, eligibleFuture, "Niko", NOW, {
      autoResumeEnabled: true,
      formatClock: fixedTime,
    });
    assert.equal(enAuto.sentence, "Niko couldn't reply: its usage is used up · continues automatically at 13:00.");
    assert.equal(enAuto.othersHint, null);
    assert.equal(enAuto.action, null);

    const zhAuto = formatFailedTurnNotice(zhIntl.formatMessage, eligibleFuture, "Niko", NOW, {
      autoResumeEnabled: true,
      formatClock: fixedTime,
    });
    assert.equal(zhAuto.sentence, "Niko 没能回复：用量已用完 · 将在 13:00 自动继续。");

    // Past resetsAt (inside 15s skew buffer / cooldown / Redis unavailable / offline wait):
    // transitions to "soon", and when server grants canRetry=true, Web renders the inline Retry action!
    const eligibleElapsed = makeNotice({
      failureClass: "quota_exhausted",
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      resetsAt: new Date(NOW - 5_000).toISOString(),
      canRetry: true,
      canManage: true,
    });
    const enElapsed = formatFailedTurnNotice(enIntl.formatMessage, eligibleElapsed, "Niko", NOW, {
      autoResumeEnabled: true,
      formatClock: fixedTime,
    });
    assert.equal(enElapsed.sentence, "Niko couldn't reply: its usage is used up · continuing automatically soon.");
    assert.equal(enElapsed.action, "retry");
    assert.equal(enElapsed.actionLabel, "Retry");
    assert.equal(
      formatFailedTurnNotice(zhIntl.formatMessage, eligibleElapsed, "Niko", NOW, {
        autoResumeEnabled: true,
        formatClock: fixedTime,
      }).sentence,
      "Niko 没能回复：用量已用完 · 即将自动继续。",
    );

    // Weekly limit (resetsAt = createdAt + 3 days > 24h TTL): must NEVER promise automatic resume!
    const weekly = makeNotice({
      failureClass: "quota_exhausted",
      createdAt: new Date(NOW).toISOString(),
      resetsAt: new Date(NOW + 3 * 24 * 3_600_000).toISOString(),
      canRetry: false,
      canManage: false,
    });
    assert.equal(
      formatFailedTurnNotice(enIntl.formatMessage, weekly, "Niko", NOW, {
        autoResumeEnabled: true,
        formatClock: fixedTime,
      }).sentence,
      "Niko couldn't reply: its usage is used up · back in 3d.",
    );
  });
});
