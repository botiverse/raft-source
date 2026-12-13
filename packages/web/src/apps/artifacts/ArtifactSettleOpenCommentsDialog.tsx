import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { TriangleAlert } from "lucide-react";
import {
  Banner,
  BannerDescription,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Spinner,
  helperText,
} from "@botiverse/raft-ui";
import type { DialogContentProps } from "@botiverse/raft-ui";

/** Open-comments confirmation state when settling a Working Artifact (#proj-workspace:#516). */
export interface SettleOpenCommentsPrompt {
  openThreadCount: number;
  canResolveAll: boolean;
  /** Non-null when `resolve_all` returned 403 or settling failed while the dialog was open. */
  error: string | null;
}

/**
 * Confirmation shown when settling an Artifact that still has unresolved comment threads (#proj-workspace:#516):
 * a `size="sm"` Dialog with two buttons (`Show comments` in Cancel's place, `Settle` primary) and an optional
 * unchecked-by-default "Resolve them too" checkbox shown only when the caller may resolve every open thread.
 */
export function ArtifactSettleOpenCommentsDialog({
  prompt,
  busy,
  onClose,
  onShowComments,
  onSettle,
  finalFocus,
}: {
  prompt: SettleOpenCommentsPrompt;
  busy: boolean;
  onClose: () => void;
  onShowComments: () => void;
  onSettle: (resolveAll: boolean) => void;
  finalFocus?: DialogContentProps["finalFocus"];
}) {
  const { formatMessage } = useIntl();
  const [resolveAll, setResolveAll] = useState(false);
  // If permissions narrowed after a 403 OPEN_COMMENTS_RESOLVE_FORBIDDEN, drop the checked state during render.
  if (!prompt.canResolveAll && resolveAll) setResolveAll(false);

  const handleOpenChange = useCallback((next: boolean) => {
    if (!next && !busy) onClose();
  }, [busy, onClose]);

  const handleCheckedChange = useCallback((checked: boolean | "indeterminate") => {
    setResolveAll(checked === true);
  }, []);

  const handleConfirm = useCallback(() => {
    onSettle(prompt.canResolveAll && resolveAll);
  }, [onSettle, prompt.canResolveAll, resolveAll]);

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent size="sm" finalFocus={finalFocus} data-testid="artifact-settle-open-comments-dialog">
        <DialogHeader>
          <DialogTitle data-testid="artifact-settle-open-comments-title">
            {formatMessage({
              id: prompt.canResolveAll
                ? "artifacts.settled.openComments.titleChoice"
                : "artifacts.settled.openComments.titleQuestion",
            })}
          </DialogTitle>
          <DialogClose disabled={busy} aria-label={formatMessage({ id: "common.close" })} />
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <DialogDescription data-testid="artifact-settle-open-comments-body">
            {helperText(
              formatMessage({ id: "artifacts.settled.openComments.body" }, { count: prompt.openThreadCount }),
              { why: "consequence", about: "open comments" },
            )}
          </DialogDescription>
          {prompt.error ? (
            <Banner status="warning" size="sm" role="alert" data-testid="artifact-settle-open-comments-error">
              <TriangleAlert />
              <BannerDescription>
                {helperText(prompt.error, { why: "recovery", about: "open comments" })}
              </BannerDescription>
            </Banner>
          ) : null}
          {prompt.canResolveAll ? (
            <Label className="flex cursor-pointer items-center gap-2 text-callout font-semibold text-foreground select-none">
              <Checkbox
                checked={resolveAll}
                disabled={busy}
                onCheckedChange={handleCheckedChange}
                data-testid="artifact-settle-resolve-all"
              />
              <span>
                {formatMessage({ id: "artifacts.settled.openComments.resolveAll" })}
              </span>
            </Label>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={onShowComments}
            data-testid="artifact-settle-show-comments"
          >
            {formatMessage({ id: "artifacts.settled.openComments.showComments" })}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={handleConfirm}
            data-testid="artifact-settle-confirm"
          >
            {busy ? <Spinner size="xs" aria-hidden="true" /> : null}
            {formatMessage({ id: "artifacts.settled.settle" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
