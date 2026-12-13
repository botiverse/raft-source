// The delivery-hold owner notices in a person's DM (shared DeliveryHoldNotice
// in the system message's actionMetadata): said in the reader's language, the
// times in the reader's time zone; anything unreadable shows the stored English.
import assert from "node:assert/strict";
import { test } from "vitest";
import { createIntl } from "react-intl";

import { deliveryHoldNoticeLine } from "../src/components/channel/deliveryHoldNotice";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

const zhIntl = createIntl({ locale: "zh-CN", messages: zhCn });
const enIntl = createIntl({ locale: "en", messages: en });
const SHANGHAI = { timeZone: "Asia/Shanghai", timeFormat: "24h" as const, locale: "zh-CN" };

const HELD = {
  kind: "delivery-hold-notice",
  version: 1,
  notice: "held_long",
  computerName: "Studio",
  agents: [{ id: "a1", name: "alice", runtime: "claude", model: "opus" }, { id: "a2", name: "bob", runtime: "claude", model: "opus" }],
  reason: "provider_limit",
  detail: "quota_exhausted",
  window: "seven_day",
  model: "Fable",
  // 15:30 UTC: 23:30 in Shanghai.
  untilMs: Date.UTC(2026, 10, 24, 15, 30),
};

const RECOVERED = {
  kind: "delivery-hold-notice",
  version: 1,
  notice: "recovered",
  computerName: "Studio",
  agents: [{ id: "a1", name: "alice" }],
  // 18:05 UTC on the 24th: 02:05 on the 25th in Shanghai.
  noticeAtMs: Date.UTC(2026, 10, 24, 18, 5),
};

test("the long-hold notice in Chinese, its reset time in the reader's time zone", () => {
  assert.equal(
    deliveryHoldNoticeLine(HELD, zhIntl, SHANGHAI),
    "计算机“Studio”上的 @alice和@bob 已超过一小时无法回复：所用账号的 Fable 每周额度已用完。模型：Claude Code opus。额度预计在 11月24日 23:30 左右重置。消息会保留，届时送达；也可以把这些 Agent 移到另一台计算机。",
  );
});

test("the recovered notice in Chinese, the earlier notice's time in the reader's time zone (the next day there)", () => {
  assert.equal(
    deliveryHoldNoticeLine(RECOVERED, zhIntl, SHANGHAI),
    "11月25日 02:05 那条通知的后续：计算机“Studio”上的 @alice 已可以回复了。",
  );
});

test("English says what the record says, in the reader's time zone and clock", () => {
  const newYork = { timeZone: "America/New_York", timeFormat: "12h" as const, locale: "en-US" };
  assert.equal(
    deliveryHoldNoticeLine({ ...HELD, agents: [HELD.agents[0]], window: null, model: null }, enIntl, newYork),
    "@alice on the computer “Studio” has not been able to reply for over an hour: the account they use has reached its usage limit. Model: Claude Code opus. The limit should reset around Nov 24, 10:30 AM. Messages are kept and will be delivered then; or move the agents to another computer.",
  );
  assert.equal(
    deliveryHoldNoticeLine({ ...HELD, reason: "credential_invalid", detail: "user_reauth" }, enIntl, newYork),
    "@alice and @bob on the computer “Studio” have not been able to reply for over an hour: the sign-in they use was rejected and must be renewed. Model: Claude Code opus. Sign in again on that computer (its Computer page), or move the agents to another computer. Messages are kept and will be delivered.",
  );
});

test("any other system message, or metadata this reader can't read, is null: the row shows its stored text", () => {
  for (const metadata of [null, undefined, { kind: "channel-announcement", change: "set" }, { ...HELD, version: 2 }, { ...HELD, agents: [] }, { ...RECOVERED, noticeAtMs: null }]) {
    assert.equal(deliveryHoldNoticeLine(metadata, zhIntl, SHANGHAI), null, JSON.stringify(metadata));
  }
});
