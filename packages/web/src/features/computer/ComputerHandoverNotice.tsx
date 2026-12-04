/**
 * Hand over a Computer (#599 PR B) on the Computer page, under its details:
 * - a pending handover, to whom and until when, for everyone who sees the
 *   page; with Cancel handover for its Attached by, its designator and server
 *   owners/admins, and Decline for its designee (`canCancel`);
 * - for those who may hand it over, "upgrade this Computer first" with the
 *   minimum version while it is below it, in the Hand over button's place.
 * Raft DS › Banner: an info banner with at most one button (BannerAction).
 */
import { Button, helperText } from "@botiverse/raft-ui";
import { useCallback, useState } from "react";
import { useIntl } from "react-intl";

import Banner from "../../components/ui/Banner";
import { showToast } from "../../components/toastBridge";
import { useAuthStore } from "../../store/authStore";
import { useServerStore } from "../../store/serverStore";
import type { ComputerHandover } from "./useComputerHandover";

export function ComputerHandoverNotice({ handover }: { handover: ComputerHandover }) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const serverSlug = useServerStore((s) => s.current?.slug ?? "");
  const { state, cancel } = handover;
  const [canceling, setCanceling] = useState(false);
  const pending = state?.handover ?? null;
  const isDesignee = pending !== null && pending.to.id === currentUserId;

  const handleCancel = useCallback(async () => {
    setCanceling(true);
    try {
      await cancel();
    } catch {
      showToast({ title: formatMessage({ id: "machine.handover.cancelFailed" }), type: "warning" });
    } finally {
      setCanceling(false);
    }
  }, [cancel, formatMessage]);
  const onCancel = useCallback(() => void handleCancel(), [handleCancel]);

  if (!state) return null;
  if (pending) {
    const name = pending.to.displayName || pending.to.name;
    const expires = intl.formatDate(new Date(pending.expiresAt), { dateStyle: "medium", timeStyle: "short" });
    return (
      <Banner
        intent="info"
        withIcon
        live={false}
        className="mt-4"
        data-testid="computer-handover-pending"
        title={formatMessage({ id: isDesignee ? "machine.handover.pending.titleYou" : "machine.handover.pending.title" }, { name })}
        actions={state.canCancel ? (
          <Button size="md" variant="default" loading={canceling} onClick={onCancel} data-testid="computer-handover-cancel">
            {formatMessage({ id: isDesignee ? "machine.handover.decline" : "machine.handover.cancel" })}
          </Button>
        ) : undefined}
      >
        {helperText(
          formatMessage({ id: isDesignee ? "machine.handover.pending.bodyYou" : "machine.handover.pending.body" }, { name, expires, slug: serverSlug }),
          { why: isDesignee ? "recovery" : "consequence", about: "handover" },
        )}
      </Banner>
    );
  }
  if (state.canDesignate && state.upgradeRequired) {
    return (
      <Banner intent="info" withIcon live={false} className="mt-4" data-testid="computer-handover-upgrade-first">
        {helperText(formatMessage({ id: "machine.handover.upgradeFirst" }, { version: state.minimumComputerVersion }), { why: "recovery", about: "Computer version" })}
      </Banner>
    );
  }
  return null;
}
