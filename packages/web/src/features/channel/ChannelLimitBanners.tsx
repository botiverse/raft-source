import { useCallback } from "react";
import { useServerStore } from "../../store/serverStore";
import { useIntl } from "react-intl";
import { TextLink } from "@botiverse/raft-ui";
import type { ServerPlan } from "@botiverse/raft-shared";
import Banner from "../../components/ui/Banner";
import { COMPOSER_EDGE_CLASS } from "../../components/message/composerHost";
import { usePaywallShown } from "../../analytics/paywall";
import { usePaywallUpgrade } from "../../hooks/usePaywallUpgrade";
import { formatFreezeDeadline } from "../../components/billing/upgradeGateCopy";
import type { Channel } from "../../store/channelStore";
import { externalFreezeUpcomingAt } from "../../utils/jointChannelLimit";

/**
 * The free plan's external channel freeze, before its time: this server is
 * over the limit and will be read-only here from then on. Its button, by role as ExternalFrozenBanner's, opens the upgrade dialog for
 * `external_channel_frozen` with the deadline (`freeze_upcoming`), so the
 * dialog says from when, not "again". No paywall_shown here: the freeze's
 * paywall is met once it starts (ExternalFrozenBanner).
 */
export function ExternalFreezeNotice({ channel }: { channel: Pick<Channel, "externalFreezeAt"> }) {
  const { formatMessage, formatDate } = useIntl();
  const role = useServerStore((s) => s.current?.role);
  // The same reading usePaywallUpgrade uses (billing first), so label and action agree.
  const plan = useServerStore((s) => s.billing?.plan || s.current?.plan);
  const paywallUpgrade = usePaywallUpgrade();
  const deadline = externalFreezeUpcomingAt(channel);
  const openUpgrade = useCallback(
    () => { if (deadline) paywallUpgrade("external_channel_frozen", "channel_banner", undefined, { kind: "freeze_upcoming", deadline }); },
    [paywallUpgrade, deadline],
  );
  if (!deadline) return null;
  const button = plan && plan !== "free" ? "message.chatPanel.viewBilling" : role === "owner" ? "billing.upgradeToPro" : "planBilling.upgrade.askOwner";
  return (
    <div className={`bg-layer-canvas ${COMPOSER_EDGE_CLASS} pt-2`}>
      <Banner
        intent="warning"
        data-testid="external-freeze-notice-banner"
        actions={(
          <TextLink onClick={openUpgrade} variant="strong" data-testid="external-freeze-notice-upgrade">
            {formatMessage({ id: button })}
          </TextLink>
        )}
      >
        {formatMessage({ id: "message.chatPanel.externalLimitFreezeNotice" }, { deadline: formatFreezeDeadline(formatDate, deadline) })}
      </Banner>
    </div>
  );
}

/**
 * The composer's place in an external channel this Free server is frozen out
 * of (over its one external channel; Warden's v4 G, cindyz): a titled warning
 * Banner saying how to post again, by role. An owner upgrades; an admin may
 * also leave the extra channels, and asks an owner to upgrade; anyone else
 * asks an owner. Every button opens the upgrade dialog for
 * `external_channel_frozen` (an owner pays, anyone else messages an owner).
 * Off Free (a paid plan's own limit) the button opens billing as before.
 */
export function ExternalFrozenBanner({ plan, onUpgrade, testId }: { plan: ServerPlan | string | undefined; onUpgrade: () => void; testId?: string }) {
  const { formatMessage } = useIntl();
  const server = useServerStore((s) => s.current);
  const role = server?.role;
  const name = server?.name ?? "";
  const free = plan === "free";
  const body = role === "owner" || role === "admin" ? "message.externalFrozen.bodyManager" : "message.externalFrozen.bodyMember";
  const button = !free ? "message.chatPanel.viewBilling" : role === "owner" ? "billing.upgradeToPro" : "planBilling.upgrade.askOwner";
  usePaywallShown(free ? "external_channel_frozen" : null, "channel_banner");
  return (
    <div className="bg-layer-canvas p-3">
      <Banner
        intent="warning"
        title={formatMessage({ id: "message.externalFrozen.title" }, { server: name })}
        data-testid={testId}
        actions={(
          <TextLink onClick={onUpgrade} variant="strong" data-testid="external-frozen-upgrade">
            {formatMessage({ id: button })}
          </TextLink>
        )}
      >
        {formatMessage({ id: body })}
      </Banner>
    </div>
  );
}

/**
 * The composer's place in a channel this server is frozen out of
 * (isExternalFreezeActive): ExternalFrozenBanner, whose button opens the
 * upgrade dialog for `external_channel_frozen`.
 */
export function ChannelLimitLockedBanner({ plan }: { plan: ServerPlan }) {
  const paywallUpgrade = usePaywallUpgrade();
  const openUpgrade = useCallback(() => paywallUpgrade("external_channel_frozen", "channel_banner"), [paywallUpgrade]);
  return <ExternalFrozenBanner plan={plan} onUpgrade={openUpgrade} testId="external-freeze-locked-banner" />;
}
