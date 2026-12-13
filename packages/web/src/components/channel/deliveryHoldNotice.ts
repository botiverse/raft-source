import type { IntlShape } from "react-intl";
import { getRuntimeDisplayName, readDeliveryHoldNotice } from "@botiverse/raft-shared";
import type { DeliveryHoldNotice } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { deliveryHoldWindowLabelId } from "../../utils/activity";
import { formatShortDateTime } from "../../utils/timeFormatting";
import type { TimeFormatOptions } from "../../utils/timeFormatting";

type NoticeIntl = Pick<IntlShape, "formatMessage" | "formatList">;
type HeldLongNotice = Extract<DeliveryHoldNotice, { notice: "held_long" }>;

/**
 * The owner notices of a long delivery hold (shared DeliveryHoldNotice in the
 * system message's `actionMetadata`: "@alice … has not been able to reply for
 * over an hour …", and "… can reply again"), in the reader's language, their
 * times in the reader's time zone and clock. The stored text (English, UTC)
 * is the record agents and older clients read; null for any other system
 * message, or metadata this reader can't read.
 */
export function deliveryHoldNoticeLine(actionMetadata: unknown, intl: NoticeIntl, timeOptions: TimeFormatOptions): string | null {
  const notice = readDeliveryHoldNotice(actionMetadata);
  if (!notice) return null;
  const agents = intl.formatList(notice.agents.map((agent) => `@${agent.name}`), { type: "conjunction" });
  if (notice.notice === "recovered") {
    return intl.formatMessage({ id: "agent.deliveryHoldNotice.recovered" }, {
      time: formatShortDateTime(notice.noticeAtMs, timeOptions),
      agents,
      count: notice.agents.length,
      computer: notice.computerName,
    });
  }
  const held = intl.formatMessage({ id: "agent.deliveryHoldNotice.heldLong" }, {
    agents,
    count: notice.agents.length,
    computer: notice.computerName,
    cause: causeOf(notice, intl),
  });
  const models = [...new Set(notice.agents.map((agent) => (
    agent.model ? `${getRuntimeDisplayName(agent.runtime)} ${agent.model}` : getRuntimeDisplayName(agent.runtime)
  )))];
  const next = notice.reason === "credential_invalid"
    ? intl.formatMessage({ id: "agent.deliveryHoldNotice.signInAgain" })
    : notice.untilMs !== null
      ? intl.formatMessage({ id: "agent.deliveryHoldNotice.resetsAround" }, { time: formatShortDateTime(notice.untilMs, timeOptions) })
      : intl.formatMessage({ id: "agent.deliveryHoldNotice.resetsLater" });
  return intl.formatMessage({ id: "agent.deliveryHoldNotice.sentences" }, {
    held,
    models: intl.formatMessage({ id: "agent.deliveryHoldNotice.models" }, { models: intl.formatList(models, { type: "unit" }) }),
    next,
  });
}

const CAUSE_IDS: Record<Exclude<HeldLongNotice["detail"], "quota_exhausted" | null>, MessageId> = {
  transient_rate_limit: "agent.deliveryHoldNotice.cause.rateLimited",
  user_reauth: "agent.deliveryHoldNotice.cause.signInRejected",
  user_model_access: "agent.deliveryHoldNotice.cause.modelAccess",
  billing: "agent.deliveryHoldNotice.cause.billing",
};

/** Why, as the server's record says it: a used-up quota names the model's own window, or the window the provider named. */
function causeOf(notice: HeldLongNotice, intl: NoticeIntl): string {
  if (notice.detail === null) {
    return intl.formatMessage({ id: notice.reason === "provider_limit" ? "agent.deliveryHoldNotice.cause.providerLimit" : "agent.deliveryHoldNotice.cause.signInInvalid" });
  }
  if (notice.detail !== "quota_exhausted") return intl.formatMessage({ id: CAUSE_IDS[notice.detail] });
  if (notice.model) {
    const window = intl.formatMessage({ id: deliveryHoldWindowLabelId(notice.window ?? undefined, true) });
    return intl.formatMessage({ id: "agent.deliveryHoldNotice.cause.modelLimit" }, { model: notice.model, window });
  }
  if (notice.window) {
    const window = intl.formatMessage({ id: deliveryHoldWindowLabelId(notice.window, false) });
    return intl.formatMessage({ id: "agent.deliveryHoldNotice.cause.windowLimit" }, { window });
  }
  return intl.formatMessage({ id: "agent.deliveryHoldNotice.cause.usageLimit" });
}
