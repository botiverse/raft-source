import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { hiddenMessageDateFormat, historyPaywallChannelName, historyPaywallPlace } from "../src/components/message/historyPaywallLabels";
import { mergedMessages } from "../src/i18n/messages";

const { formatMessage } = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") });

/**
 * What the history paywall tells the upgrade dialog about where it is (task
 * #24, proposal C): only a named channel is named; a DM, a thread or an agent's
 * lounge reads as "this conversation" / "this thread" in the dialog.
 */

test("only a named channel gives the dialog its name", () => {
  assert.equal(historyPaywallChannelName({ type: "channel", name: "roadmap" }, formatMessage), "#roadmap");
  assert.equal(historyPaywallChannelName({ type: "channel", name: "ask-scout", loungeAgentId: "agent-1" }, formatMessage), undefined, "an agent's lounge");
  assert.equal(historyPaywallChannelName({ type: "dm", name: "dm-ada" }, formatMessage), undefined);
  assert.equal(historyPaywallChannelName({ type: "thread", name: "thread-1" }, formatMessage), undefined);
  assert.equal(historyPaywallChannelName({ type: "channel", name: "" }, formatMessage), undefined);
  assert.equal(historyPaywallChannelName(null, formatMessage), undefined);
});

test("a hidden message's date carries its year only when it is not this year's", () => {
  const thisYear = `${new Date().getUTCFullYear()}-03-03T12:00:00.000Z`;
  assert.deepEqual(hiddenMessageDateFormat(thisYear), { month: "long", day: "numeric" });
  assert.deepEqual(hiddenMessageDateFormat("2019-03-03T12:00:00.000Z", "Asia/Shanghai"), { month: "long", day: "numeric", year: "numeric", timeZone: "Asia/Shanghai" });
  assert.equal(new Date("2019-03-03T12:00:00.000Z").toLocaleDateString("en-US", hiddenMessageDateFormat("2019-03-03T12:00:00.000Z", "UTC")), "March 3, 2019");
});

test("historyPaywallPlace: a DM and a thread have their own scope; a channel's carries its name", () => {
  assert.deepEqual(historyPaywallPlace({ type: "channel", name: "roadmap" }, formatMessage), { scope: "channel", channelName: "#roadmap" });
  assert.deepEqual(historyPaywallPlace({ type: "dm", name: "dm-ada" }, formatMessage), { scope: "dm", channelName: undefined });
  assert.deepEqual(historyPaywallPlace({ type: "thread", name: "thread-1" }, formatMessage), { scope: "thread", channelName: undefined });
  assert.deepEqual(historyPaywallPlace(null, formatMessage), { scope: "channel", channelName: undefined });
});
