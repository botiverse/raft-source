import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { Button, helperText } from "@botiverse/raft-ui";
import Banner from "../../components/ui/Banner";
import type { MessageId } from "../../i18n/messages";
import { AppUpdateReviewDialog } from "./AppUpdateReviewDialog";
import type { AppUpdateReviewApp } from "./AppUpdateReviewDialog";
import { appUpdateChangeKinds } from "./appUpdateReview";
import type { AppUpdateChangeKind, AppUpdateReview } from "./appUpdateReview";

const KIND_MESSAGE: Record<AppUpdateChangeKind["kind"], MessageId> = {
  scopes: "apps.updateReview.change.scopes",
  groups: "apps.updateReview.change.groups",
  text: "apps.updateReview.change.text",
  endpoint: "apps.updateReview.change.endpoint",
};

/**
 * An installed App's update that waits on an admin, at the top of its detail
 * (App detail v6, D17): one warning banner that names the kinds of change it
 * has (more login permissions, more server data, new agent text, a new card
 * button address) and says none of it applies before an approval; Review
 * opens the review dialog, where Approve update is. Only someone who may
 * approve gets Review (`onApprove`).
 *
 * `onApprove` approves what the dialog shows and resolves true once it went
 * through (the dialog closes; the caller reads the installation again, which
 * takes this banner away), false when it was refused (the dialog stays, with
 * `error` and what the caller read again).
 */
export function AppUpdatePending({ app, review, approving, error, onApprove, onDismissError }: {
  app: AppUpdateReviewApp;
  review: AppUpdateReview;
  approving: boolean;
  error: string | null;
  onApprove?: () => Promise<boolean>;
  /** The dialog closed: its refusal goes with it. */
  onDismissError: () => void;
}) {
  const { formatMessage, formatList } = useIntl();
  const [open, setOpen] = useState(false);
  const openReview = useCallback(() => setOpen(true), []);
  const close = useCallback(() => {
    setOpen(false);
    onDismissError();
  }, [onDismissError]);
  const approve = useCallback(async () => {
    if (!onApprove) return;
    if (await onApprove()) setOpen(false);
  }, [onApprove]);

  const kinds = appUpdateChangeKinds(review);
  const body = kinds.length > 0
    ? formatMessage({ id: "apps.updateReview.banner.body" }, {
      app: app.name,
      changes: formatList(kinds.map((kind) => formatMessage({ id: KIND_MESSAGE[kind.kind] }, kind.kind === "scopes" ? { count: kind.count } : undefined)), { type: "conjunction" }),
    })
    : formatMessage({ id: "apps.updateReview.banner.bodyOther" }, { app: app.name });

  return (
    <>
      <Banner
        intent="warning"
        density="sm"
        withIcon
        live={false}
        data-testid="app-update-pending"
        data-app-update-kinds={kinds.map((kind) => kind.kind).join(" ")}
        title={formatMessage({ id: "apps.updateReview.banner.title" })}
        actions={onApprove ? (
          <Button type="button" size="sm" variant="outline" onClick={openReview} data-testid="app-update-pending-review">
            {formatMessage({ id: "apps.updateReview.banner.review" })}
          </Button>
        ) : undefined}
      >
        {helperText(body, { why: "consequence", about: "app update" })}
      </Banner>
      {open && onApprove ? (
        <AppUpdateReviewDialog app={app} review={review} approving={approving} error={error} onApprove={approve} onClose={close} />
      ) : null}
    </>
  );
}
