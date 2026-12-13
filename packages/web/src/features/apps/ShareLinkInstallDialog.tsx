import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, Field, FieldDescription, FieldError, FieldLabel, Input, helperText } from "@botiverse/raft-ui";
import { useCallback, useId, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { useIntl } from "react-intl";
import { useNavigate } from "react-router-dom";
import { integrationInvitePath } from "@botiverse/raft-shared";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../components/ui/NarrowDialog";
import { shareLinkInviteToken } from "./shareLinkInviteToken";

/**
 * "Install from a share link" (v33 B1 share-link), from the Apps page's Add menu: paste the link
 * another server's maker sent (`/integration-invites/<token>`, from any Raft address), Continue
 * opens that link's page here (IntegrationInvitePage: who shared it, what it asks for, Add). A
 * pasted text that isn't such a link says so under the field and goes nowhere.
 */
export function ShareLinkInstallDialog({ onClose }: { onClose: () => void }) {
  const { formatMessage } = useIntl();
  const navigate = useNavigate();
  const formId = useId();
  // The dialog is for pasting the link: focus starts in its field, not on Close.
  const inputRef = useRef<HTMLInputElement>(null);
  const [link, setLink] = useState("");
  const [invalid, setInvalid] = useState(false);
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setLink(event.target.value);
    setInvalid(false);
  }, []);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) onClose();
  }, [onClose]);
  const handleSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const token = shareLinkInviteToken(link);
    if (!token) {
      setInvalid(true);
      return;
    }
    onClose();
    navigate(integrationInvitePath(token));
  }, [link, navigate, onClose]);
  const title = formatMessage({ id: "apps.add.shareLink" });
  const closeLabel = formatMessage({ id: "common.close" });
  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        className="max-w-md"
        initialFocus={inputRef}
        data-testid="apps-share-link-dialog"
        title={title}
        closeLabel={closeLabel}
        header={(
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogClose aria-label={closeLabel} />
          </DialogHeader>
        )}
      >
        <DialogBody className="grid gap-4 font-normal">
          <form id={formId} onSubmit={handleSubmit} noValidate>
            <Field invalid={invalid}>
              <FieldLabel>{formatMessage({ id: "apps.add.shareLinkLabel" })}</FieldLabel>
              <Input
                ref={inputRef}
                type="url"
                aria-required="true"
                value={link}
                onChange={handleChange}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-invalid={invalid || undefined}
                className="font-mono"
                data-testid="apps-share-link-input"
              />
              {invalid ? (
                <FieldError match data-testid="apps-share-link-invalid">{formatMessage({ id: "apps.add.shareLinkInvalid" })}</FieldError>
              ) : (
                <FieldDescription>
                  {helperText(formatMessage({ id: "apps.add.shareLinkHint" }), { why: "recovery", about: "share link" })}
                </FieldDescription>
              )}
            </Field>
          </form>
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <DialogClose render={<Button size="lg" variant="ghost" />}>{formatMessage({ id: "common.confirm.cancel" })}</DialogClose>
          <DialogCommit>
            {(inHead) => (
              <Button type="submit" form={formId} size={inHead ? "md" : "lg"} variant="primary" disabled={!link.trim()} data-testid="apps-share-link-continue">
                {formatMessage({ id: "apps.add.shareLinkContinue" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
