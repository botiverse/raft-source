import { useCallback, useId, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  Badge,
  Button,
  CopyableCode,
  CopyableCodeAction,
  CopyableCodeRoot,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  InlineCode,
  ListRow,
  ListRowBody,
  ListRowDescription,
  ListRowGroup,
  ListRowIcon,
  ListRowMeta,
  ListRowTitle,
  ListRowTop,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { APP_WHEN_TO_USE_MAX_CODE_POINTS, appPromptTextFieldsAsRead, countAppWhenToUseCharacters } from "@botiverse/raft-shared";
import Banner from "../../components/ui/Banner";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../components/ui/NarrowDialog";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import { groupCopy, scopeDescription } from "../../components/integrations/appPermissionCopy";
import type { AppPromptTextFields } from "../../lib/appPromptText";
import { wordDiff } from "../../lib/wordDiff";
import type { MessageId } from "../../i18n/messages";
import type { AppUpdateReview } from "./appUpdateReview";
import { privacyGroupLineId } from "./appPrivacyLines";

/** Who the update is from, for the head: the App's icon, name and developer (an installed App's view fits). */
export type AppUpdateReviewApp = { name: string; logoUrl?: string | null; defaultLogoSeed: string; developer?: string | null };

type PermissionKind = "scope" | "group";
type Mark = "added" | "removed";

/** A scope or group: what it allows in plain words, and a scope's raw name in mono; a change's badge at the end. */
function PermissionRow({ kind, value, mark }: { kind: PermissionKind; value: string; mark?: Mark }) {
  const { formatMessage } = useIntl();
  const group = kind === "group" ? groupCopy(value, formatMessage) : null;
  // A group is named as the Privacy card names it, with what it covers under it.
  const groupLine = kind === "group" ? privacyGroupLineId(value) : null;
  const text: ReactNode = kind === "scope" ? scopeDescription(value, formatMessage)
    : groupLine ? formatMessage({ id: groupLine }) : <InlineCode>{value}</InlineCode>;
  const removed = mark === "removed";
  return (
    <ListRow variant="plain" interactive={false} data-app-update-item={value} data-app-update-kind={kind} data-app-update-change={mark ?? "unchanged"}>
      <ListRowBody>
        {removed
          ? <Text.Sans size="small" variant="note" render={<del />} className="line-through">{text}</Text.Sans>
          : <Text.Sans size="small" render={<span />}>{text}</Text.Sans>}
        {kind === "scope" ? <Text.Mono size="meta" variant="note" render={<span />} className="break-all">{value}</Text.Mono> : null}
        {group ? <Text.Sans size="caption" variant="note" render={<span />}>{group.summary}</Text.Sans> : null}
      </ListRowBody>
      {mark ? (
        <Badge appearance="soft" variant={removed ? "danger" : "success"} className="shrink-0">
          {formatMessage({ id: removed ? "apps.updateReview.removed" : "apps.updateReview.added" })}
        </Badge>
      ) : null}
    </ListRow>
  );
}

function ReviewSection({ title, note, testId, children }: { title: string; note?: string; testId: string; children: ReactNode }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="stack-y-1.5" data-testid={testId}>
      <Text.Sans size="group" id={titleId}>{title}</Text.Sans>
      {note ? <Text.Sans size="caption" variant="muted">{helperText(note, { why: "consequence", about: "app update" })}</Text.Sans> : null}
      <ListRowGroup>{children}</ListRowGroup>
    </section>
  );
}

/**
 * The scopes or the groups an update changes: what it adds, then what it
 * removes, then the ones it keeps folded behind one row (Approve update
 * records the whole set, so every one of them is here to read).
 */
function PermissionSection({ kind, title, testId, added, removed, unchanged }: {
  kind: PermissionKind;
  title: string;
  testId: string;
  added: readonly string[];
  removed: readonly string[];
  unchanged: readonly string[];
}) {
  const { formatMessage } = useIntl();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  if (added.length === 0 && removed.length === 0) return null;
  return (
    <ReviewSection title={title} testId={testId}>
      {added.map((value) => <PermissionRow key={`added:${value}`} kind={kind} value={value} mark="added" />)}
      {removed.map((value) => <PermissionRow key={`removed:${value}`} kind={kind} value={value} mark="removed" />)}
      {unchanged.length > 0 ? (
        <>
          <ListRow variant="plain" aria-expanded={open} onClick={toggle} data-testid={`${testId}-unchanged-toggle`}>
            <ListRowIcon>{open ? <ChevronDown /> : <ChevronRight />}</ListRowIcon>
            {/* Secondary (the row's description: regular weight, the secondary ink), so what changed is read first. */}
            <ListRowBody>
              <ListRowDescription>{formatMessage({ id: "apps.updateReview.unchanged" }, { count: unchanged.length })}</ListRowDescription>
            </ListRowBody>
          </ListRow>
          {/* Direct rows of the group (its hairlines are between siblings), only while open. */}
          {open ? unchanged.map((value) => <PermissionRow key={`unchanged:${value}`} kind={kind} value={value} />) : null}
        </>
      ) : null}
    </ReviewSection>
  );
}

// The fields as the App editor names them, where the publisher writes them.
const TEXT_FIELDS: readonly { field: keyof AppPromptTextFields; label: MessageId }[] = [
  { field: "name", label: "settings.connectedApps.appNameLabel" },
  { field: "description", label: "settings.connectedApps.descriptionLabel" },
  { field: "whenToUse", label: "settings.connectedApps.whenToUseLabel" },
];

/**
 * The agent text, field by field as agents read it, each changed word marked:
 * inserted on green, deleted struck on red. A field that didn't change shows
 * plain, as Approve update confirms the whole text; one empty before and
 * after is left out.
 */
function TextSection({ before, after }: { before: AppPromptTextFields | null; after: AppPromptTextFields }) {
  const { formatMessage } = useIntl();
  const was = appPromptTextFieldsAsRead(before ?? { name: "" });
  const now = appPromptTextFieldsAsRead(after);
  return (
    <ReviewSection title={formatMessage({ id: "apps.updateReview.text.title" })} note={formatMessage({ id: "apps.updateReview.text.note" })} testId="app-update-review-text">
      {TEXT_FIELDS.map(({ field, label }) => {
        if (!was[field] && !now[field]) return null;
        const changed = was[field] !== now[field];
        return (
          <ListRow key={field} variant="plain" interactive={false} data-app-update-text-field={field} data-app-update-change={changed ? "changed" : "unchanged"}>
            <ListRowBody>
              <ListRowTop>
                <ListRowTitle>{formatMessage({ id: label })}</ListRowTitle>
                {/* When to use has a length limit: how much of it the new text takes. */}
                {field === "whenToUse" && changed && after.whenToUse ? (
                  <ListRowMeta>{formatMessage({ id: "apps.updateReview.text.count" }, { count: countAppWhenToUseCharacters(after.whenToUse), max: APP_WHEN_TO_USE_MAX_CODE_POINTS })}</ListRowMeta>
                ) : null}
              </ListRowTop>
              {/* raft-ui has no inline text diff: <ins>/<del> on the soft success and danger tints. */}
              <Text.Mono size="code" render={<span />} className="whitespace-pre-wrap break-words">
                {wordDiff(was[field], now[field]).map((part, index) => (
                  part.kind === "insert" ? <ins key={index} className="rounded-sm bg-success-soft no-underline">{part.text}</ins>
                    : part.kind === "delete" ? <del key={index} className="rounded-sm bg-danger-soft line-through">{part.text}</del>
                      : <span key={index}>{part.text}</span>
                ))}
              </Text.Mono>
            </ListRowBody>
          </ListRow>
        );
      })}
    </ReviewSection>
  );
}

/** The card buttons' address the update changes: what that address is, the one allowed before struck, the new one to check. */
function EndpointSection({ appName, endpoint }: { appName: string; endpoint: { current: string; allowed: string | null } }) {
  const { formatMessage } = useIntl();
  return (
    <ReviewSection title={formatMessage({ id: "apps.detail.inRaft.cards.title" })} testId="app-update-review-endpoint">
      <ListRow variant="plain" interactive={false}>
        <ListRowBody>
          <Text.Sans size="small" render={<span />}>{formatMessage({ id: "apps.updateReview.endpoint.description" }, { app: appName })}</Text.Sans>
        </ListRowBody>
      </ListRow>
      <ListRow variant="plain" interactive={false}>
        <ListRowBody className="stack-y-1.5">
          {/* The one allowed before, struck, with the mark that the address below is new; then the new one, full width. */}
          <span className="flex min-w-0 items-start justify-between gap-2">
            {endpoint.allowed ? (
              <Text.Mono size="meta" variant="note" render={<del />} className="min-w-0 break-all line-through" data-app-update-old-endpoint="">{endpoint.allowed}</Text.Mono>
            ) : <span />}
            <Badge appearance="soft" variant="success" className="shrink-0">{formatMessage({ id: "apps.updateReview.endpoint.newAddress" })}</Badge>
          </span>
          {/* An address to check, not to open: mono, with its copy button, wrapping. */}
          <CopyableCodeRoot className="w-full min-w-0">
            <CopyableCode className="break-all" data-app-update-endpoint="">{endpoint.current}</CopyableCode>
            <CopyableCodeAction aria-label={formatMessage({ id: "settings.connectedApps.cardButtons.copyEndpoint" })} />
          </CopyableCodeRoot>
        </ListRowBody>
      </ListRow>
    </ReviewSection>
  );
}

/**
 * "Review {app}'s update" (App detail v6, D17), opened by Review on the
 * detail's update banner: a section for each kind of change the update has
 * (login scopes, data groups, the agent text, the card buttons' address),
 * then Not now and Approve update, which approves exactly what is shown
 * (the caller's request; a refusal stays here in `error`, with what the
 * caller read again in place).
 */
export function AppUpdateReviewDialog({ app, review, approving, error, onApprove, onClose }: {
  app: AppUpdateReviewApp;
  review: AppUpdateReview;
  approving: boolean;
  error: string | null;
  onApprove: () => void;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const title = formatMessage({ id: "apps.updateReview.title" }, { app: app.name });
  const { change, promptText, actionEndpoint } = review;
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !approving) onClose();
  }, [approving, onClose]);
  const removes = change.removedScopes.length + change.removedGroups.length > 0;
  return (
    <Dialog open onOpenChange={handleOpenChange} disablePointerDismissal>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        aria-labelledby={titleId}
        data-testid="app-update-review"
        title={title}
        titleId={titleId}
        closeLabel={formatMessage({ id: "common.close" })}
        closeDisabled={approving}
        header={(
          <DialogHeader>
            <div className="flex min-w-0 items-center gap-2">
              <ConnectedAppLogo name={app.name} logoUrl={app.logoUrl} seed={app.defaultLogoSeed} size="xs" />
              <DialogTitle id={titleId}>{title}</DialogTitle>
            </div>
            <DialogClose aria-label={formatMessage({ id: "common.close" })} disabled={approving} />
          </DialogHeader>
        )}
      >
        <DialogBody className="grid gap-4">
          {app.developer ? (
            <Text.Sans size="small" variant="note" data-testid="app-update-review-developer">
              {formatMessage({ id: "apps.updateReview.byDeveloper" }, { developer: app.developer })}
            </Text.Sans>
          ) : null}
          <PermissionSection
            kind="scope"
            title={formatMessage({ id: "apps.updateReview.scopes.title" })}
            testId="app-update-review-scopes"
            added={change.addedScopes}
            removed={change.removedScopes}
            unchanged={change.unchangedScopes}
          />
          <PermissionSection
            kind="group"
            title={formatMessage({ id: "apps.updateReview.groups.title" })}
            testId="app-update-review-groups"
            added={change.addedGroups}
            removed={change.removedGroups}
            unchanged={change.unchangedGroups}
          />
          {promptText ? <TextSection before={promptText.before} after={promptText.after} /> : null}
          {actionEndpoint ? <EndpointSection appName={app.name} endpoint={actionEndpoint} /> : null}
          {error ? <Banner intent="warning" density="sm" data-testid="app-update-review-error">{helperText(error, { why: "recovery", about: "app update" })}</Banner> : null}
          <DialogDescription>
            {helperText(formatMessage({ id: "apps.updateReview.note" }, { removed: removes ? "yes" : "no" }), { why: "consequence", about: "app update" })}
          </DialogDescription>
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <Button type="button" variant="ghost" size="lg" onClick={onClose} disabled={approving}>
            {formatMessage({ id: "apps.updateReview.notNow" })}
          </Button>
          <DialogCommit>
            {(inHead) => (
              <Button
                type="button"
                variant="primary"
                size={inHead ? "md" : "lg"}
                loading={approving}
                loadingLabel={formatMessage({ id: "settings.connectedApps.appNotifications.approving" })}
                disabled={approving}
                onClick={onApprove}
                data-testid="app-update-review-approve"
              >
                {formatMessage({ id: "settings.connectedApps.appNotifications.approveUpdate" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
