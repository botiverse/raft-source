/**
 * Hand over a Computer (#599 PR B; 更换授权人): "Hand over this Computer
 * to…", from the Computer page's Hand over button (ComputerHandoverButton).
 * Opened by the Computer's Attached by or a server owner/admin. The people
 * offered are those the server accepts (computerHandoverService.ts): owners
 * and admins of the server (the fresh-attach rule) other than the Attached by;
 * an admin may pick themselves. The banners say how it completes (the
 * designee signs in on that machine within 24 hours) and Warden's runtime
 * sign-in warning, naming the Computer: the Attached by's Claude and Codex
 * sign-ins there stay in use until they sign out on that machine.
 *
 * Raft DS: a small task Dialog (md) with a Combobox for the person, an info
 * and a warning Banner, and Cancel + the verb in the footer; a sheet on a
 * phone (as TransferComputerOwnerDialog).
 */
import {
  Button,
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxList,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { getServerCapabilities } from "@botiverse/raft-shared";
import { ChevronDown } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";

import Banner from "../../components/ui/Banner";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../components/ui/NarrowDialog";
import type { ServerMember } from "../../store/serverStore";

export function HandOverComputerDialog({
  computerName,
  serverSlug,
  attacherUserId,
  attacherName,
  registrantMoves,
  currentUserId,
  members,
  onHandOver,
  onClose,
}: {
  computerName: string;
  /** For the command the designee runs: `raft-computer handover accept /<slug>`. */
  serverSlug: string;
  attacherUserId: string;
  /** The Attached by's name, for the sign-in warning when someone else hands it over. */
  attacherName: string;
  /** The machine row is the Attached by's (`machine.userId`): accepting moves it to the designee too. */
  registrantMoves: boolean;
  currentUserId: string | null;
  members: readonly ServerMember[];
  /** Rejects to keep the dialog open with the failure shown; resolves to close. */
  onHandOver: (toUserId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const people = useMemo(
    // The server's rule (computerHandoverService designeeEligible): not a Guest, may attach a Computer here.
    () => members.filter((member) => member.role !== "guest" && getServerCapabilities(member.role).registerMachines && member.userId !== attacherUserId),
    [members, attacherUserId],
  );
  const byId = useMemo(() => new Map(people.map((member) => [member.userId, member])), [people]);
  const personIds = useMemo(() => people.map((member) => member.userId), [people]);
  const personLabel = useCallback((userId: string) => {
    const member = byId.get(userId);
    if (!member) return "";
    const name = member.displayName || member.name;
    return member.userId === currentUserId ? formatMessage({ id: "machine.owner.dialog.you" }, { name }) : name;
  }, [byId, currentUserId, formatMessage]);
  const [personId, setPersonId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const controlRef = useRef<HTMLDivElement | null>(null);

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !saving) onClose();
  }, [onClose, saving]);
  const handleSubmit = useCallback(async (event?: { preventDefault(): void }) => {
    event?.preventDefault();
    if (!personId || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      await onHandOver(personId);
    } catch {
      setFailed(true);
      setSaving(false);
    }
  }, [onHandOver, personId, saving]);
  const handleConfirm = useCallback(() => void handleSubmit(), [handleSubmit]);

  const title = formatMessage({ id: "machine.handover.dialog.title" });
  const signIns = currentUserId === attacherUserId
    ? formatMessage({ id: "machine.handover.dialog.signInsYours" }, { computer: computerName })
    : formatMessage({ id: "machine.handover.dialog.signInsTheirs" }, { computer: computerName, name: attacherName });
  return (
    <Dialog open disablePointerDismissal={saving} onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        size="md"
        data-testid="hand-over-computer-dialog"
        title={title}
        closeLabel={formatMessage({ id: "common.close" })}
        closeDisabled={saving}
        header={(
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogClose aria-label={formatMessage({ id: "common.close" })} disabled={saving} />
          </DialogHeader>
        )}
      >
        <DialogBody className="grid gap-4 font-normal" unstable_scrollArea>
          <form className="grid gap-4" onSubmit={handleSubmit} noValidate>
            <Text.Sans size="small" className="font-semibold" data-testid="hand-over-computer-name">{computerName}</Text.Sans>
            <Field>
              <FieldLabel>{formatMessage({ id: "machine.handover.dialog.personLabel" })}</FieldLabel>
              <Combobox<string>
                autoHighlight
                items={personIds}
                value={personId}
                onValueChange={setPersonId}
                itemToStringLabel={personLabel}
              >
                <ComboboxControl ref={controlRef} className="w-full">
                  <ComboboxInput
                    className="text-field font-field"
                    placeholder={formatMessage({ id: "machine.handover.dialog.personPlaceholder" })}
                    data-testid="hand-over-person"
                    suppressPasswordManager
                  />
                  <ChevronDown aria-hidden />
                </ComboboxControl>
                <ComboboxContent align="start" anchor={controlRef} className="w-(--anchor-width)">
                  <ComboboxList>
                    {(userId: string) => (
                      <ComboboxItem key={userId} value={userId} data-testid={`hand-over-person-${userId}`}>
                        <span className="truncate">{personLabel(userId)}</span>
                        <ComboboxItemIndicator />
                      </ComboboxItem>
                    )}
                  </ComboboxList>
                  <ComboboxEmpty>{formatMessage({ id: "machine.handover.dialog.noMatch" })}</ComboboxEmpty>
                </ComboboxContent>
              </Combobox>
            </Field>
            <Banner intent="info" withIcon density="sm" live={false} data-testid="hand-over-how">
              {helperText(formatMessage({ id: "machine.handover.dialog.how" }, { slug: serverSlug }), { why: "consequence", about: "handover" })}
            </Banner>
            {registrantMoves ? (
              <Banner intent="info" withIcon density="sm" live={false} data-testid="hand-over-registrant">
                {helperText(formatMessage({ id: "machine.handover.dialog.registrant" }), { why: "consequence", about: "machine registrant" })}
              </Banner>
            ) : null}
            <Banner intent="warning" withIcon density="sm" live={false} data-testid="hand-over-sign-ins">
              {helperText(signIns, { why: "recovery", about: "runtime sign-ins" })}
            </Banner>
            {failed ? (
              <Banner intent="warning" density="sm" data-testid="hand-over-failed">
                {formatMessage({ id: "machine.handover.dialog.failed" })}
              </Banner>
            ) : null}
          </form>
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <DialogClose render={<Button size="lg" variant="ghost" />} disabled={saving}>
            {formatMessage({ id: "common.confirm.cancel" })}
          </DialogClose>
          <DialogCommit>
            {(inHead) => (
              <Button
                size={inHead ? "md" : "lg"}
                variant="primary"
                disabled={!personId}
                loading={saving}
                loadingLabel={formatMessage({ id: "machine.handover.dialog.saving" })}
                onClick={handleConfirm}
                data-testid="hand-over-confirm"
              >
                {formatMessage({ id: "machine.handover.button" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
