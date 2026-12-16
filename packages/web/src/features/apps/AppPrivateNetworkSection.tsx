import { useCallback, useId, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import {
  Button,
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
  DialogDescription,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Text,
  Textarea,
  helperText,
} from "@botiverse/raft-ui";
import { PRIVATE_NETWORK_GRANT_MAX_RANGES } from "@botiverse/raft-shared/src/privateNetworkGrant";
import { useIntl } from "react-intl";
import ConfirmDialog from "../../components/ConfirmDialog";
import Banner from "../../components/ui/Banner";
import type { MessageId } from "../../i18n/messages";
import { ConnectedAppEditorSection } from "./connected-apps/ConnectedAppEditorSection";
import { appPrivateNetworkCanAllow, appPrivateNetworkStaleReason, appPrivateNetworkState, readTypedRanges } from "./appPrivateNetworkAccess";
import type { AppPrivateNetworkAccess, AppPrivateNetworkStaleReason, AppPrivateNetworkState, TypedRanges } from "./appPrivateNetworkAccess";
import type { AllowPrivateNetworkOutcome } from "./useAppPrivateNetworkAccess";

const STATUS: Record<AppPrivateNetworkState, MessageId> = {
  ineligible: "settings.connectedApps.privateNetwork.status.off",
  no_manifest: "settings.connectedApps.privateNetwork.status.off",
  off: "settings.connectedApps.privateNetwork.status.off",
  allowed: "settings.connectedApps.privateNetwork.status.allowed",
  not_in_force: "settings.connectedApps.privateNetwork.status.notInForce",
};

const STALE: Record<AppPrivateNetworkStaleReason, MessageId> = {
  disabled: "settings.connectedApps.privateNetwork.stale.disabled",
  not_server_private: "settings.connectedApps.privateNetwork.stale.notServerPrivate",
  no_manifest: "settings.connectedApps.privateNetwork.stale.noManifest",
  origin_moved: "settings.connectedApps.privateNetwork.stale.originMoved",
};

type OpenDialog =
  /** `origin`: the App's manifest origin as shown, sent exactly; `changed`: it replaced the one shown before (409). */
  | { kind: "allow"; origin: string; changed: boolean }
  | { kind: "remove" };

/** What the field says of a typed list it won't send (`readTypedRanges`), in the person's words. */
function typedRangesProblem(typed: Exclude<TypedRanges, { ok: true }>, formatMessage: ReturnType<typeof useIntl>["formatMessage"]): string {
  if (typed.problem === "empty") return formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.empty" });
  if (typed.problem === "too_many") return formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.tooMany" }, { max: PRIVATE_NETWORK_GRANT_MAX_RANGES });
  return formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.notARange" }, { value: typed.value });
}

/**
 * The App editor's Private network access section (#proj-apps:#169) for an
 * App made on this Server, as its owners and admins read it
 * (useAppPrivateNetworkAccess; anyone else gets no answer, so no section). It
 * acts at once, not with the form's Save: Allow and Change confirm in a
 * dialog, Remove in another. It draws the answer:
 * - `ineligible` / `no_manifest`: one line why (shared or published, turned
 *   off, no https agent manifest URL), no controls;
 * - `off`: the App's address (its manifest origin, exactly) and Allow private
 *   address;
 * - `allowed`: the address, the ranges, who allowed it and when; Change, Remove;
 * - `not_in_force`: a grant that gives agents nothing (the App turned off,
 *   shared or published, or its manifest moved), said in a warning banner
 *   over it so a stale one is seen and removed (Warden); Remove, and Allow new
 *   address where the App can have one at its new origin.
 * The allow dialog holds the ranges (one per line, a shape check before
 * sending; the server's refusal of a range under the field) and says plainly
 * that agents on this server's self-hosted Computers whose Owner is an owner
 * or admin here will reach the address, and cloud agents won't. The server's
 * second step comes from `onAllow` (the step-up dialog); closing it leaves the
 * dialog as it was.
 */
export function AppPrivateNetworkSection({ view, onAllow, onRemove }: {
  view: AppPrivateNetworkAccess;
  onAllow: (origin: string, addressRanges: string[]) => Promise<AllowPrivateNetworkOutcome>;
  onRemove: () => Promise<void>;
}) {
  const { formatMessage, formatDate } = useIntl();
  const fieldId = useId();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [rangesText, setRangesText] = useState("");
  const [rangesError, setRangesError] = useState<string | null>(null);
  // Where focus goes when a dialog closes: the section's first button (DS: the nearest related element).
  const actionRef = useRef<HTMLButtonElement>(null);
  const state = appPrivateNetworkState(view);
  const { grant, manifestOrigin, appName } = view;
  const canAllow = appPrivateNetworkCanAllow(view);

  const closeDialog = useCallback(() => setDialog(null), []);
  const openAllow = useCallback(() => {
    if (!manifestOrigin) return;
    setRangesText(grant ? grant.addressRanges.join("\n") : "");
    setRangesError(null);
    setDialog({ kind: "allow", origin: manifestOrigin, changed: false });
  }, [grant, manifestOrigin]);
  const openRemove = useCallback(() => setDialog({ kind: "remove" }), []);
  const handleRangesChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => setRangesText(event.target.value), []);

  const confirmAllow = useCallback(async () => {
    if (dialog?.kind !== "allow") return;
    const typed = readTypedRanges(rangesText);
    if (!typed.ok) {
      setRangesError(typedRangesProblem(typed, formatMessage));
      return;
    }
    setRangesError(null);
    const outcome = await onAllow(dialog.origin, typed.ranges);
    if (outcome.kind === "origin_changed") setDialog({ kind: "allow", origin: outcome.origin, changed: true });
    else if (outcome.kind === "ranges_refused") setRangesError(outcome.message ?? formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.refused" }));
    else setDialog(null);
  }, [dialog, formatMessage, onAllow, rangesText]);

  const button = (label: MessageId, onClick: () => void, first: boolean) => (
    <Button ref={first ? actionRef : undefined} type="button" size="md" onClick={onClick} data-private-network-action={label.split(".").pop()}>
      {formatMessage({ id: label })}
    </Button>
  );
  const when = grant ? formatDate(new Date(grant.updatedAt), { dateStyle: "medium" }) : "";

  let body;
  if (state === "ineligible" || state === "no_manifest") {
    const why: MessageId = state === "no_manifest"
      ? "settings.connectedApps.privateNetwork.noManifest"
      : view.ineligibleReason === "disabled"
        ? "settings.connectedApps.privateNetwork.ineligible.disabled"
        : "settings.connectedApps.privateNetwork.ineligible.notServerPrivate";
    // The section's state in words, nothing to change: body text, not helper text.
    body = <Text.Sans size="small" render={<p />} data-private-network-why="">{formatMessage({ id: why })}</Text.Sans>;
  } else {
    body = (
      <>
        {state === "not_in_force" ? (
          <Banner intent="warning" density="sm" live={false} title={formatMessage({ id: "settings.connectedApps.privateNetwork.status.notInForce" })} data-private-network-stale="">
            {helperText(formatMessage({ id: STALE[appPrivateNetworkStaleReason(view)] }, { origin: manifestOrigin ?? "" }), { why: "recovery", about: "private network access" })}
          </Banner>
        ) : null}
        <DescriptionList direction="vertical" className="grid gap-4">
          <DescriptionItem>
            <DescriptionTerm>{formatMessage({ id: "settings.connectedApps.privateNetwork.address" })}</DescriptionTerm>
            <DescriptionDetails>
              <Text.Mono size="code" render={<p />} className="break-all" data-private-network-origin="">{grant?.origin ?? manifestOrigin}</Text.Mono>
            </DescriptionDetails>
          </DescriptionItem>
          {grant ? (
            <DescriptionItem>
              <DescriptionTerm>{formatMessage({ id: "settings.connectedApps.privateNetwork.ranges" })}</DescriptionTerm>
              <DescriptionDetails className="grid gap-1">
                <ul className="stack-y-1" data-private-network-ranges="">
                  {grant.addressRanges.map((range) => (
                    <li key={range}><Text.Mono size="code" render={<span />} className="break-all">{range}</Text.Mono></li>
                  ))}
                </ul>
                <Text.Sans size="caption" render={<p />} data-private-network-by="">
                  {grant.updatedBy
                    ? formatMessage({ id: "settings.connectedApps.privateNetwork.allowedBy" }, { name: grant.updatedBy.name, date: when })
                    : formatMessage({ id: "settings.connectedApps.privateNetwork.allowedOn" }, { date: when })}
                </Text.Sans>
              </DescriptionDetails>
            </DescriptionItem>
          ) : null}
        </DescriptionList>
        <div className="flex flex-wrap gap-2">
          {state === "off" ? button("settings.connectedApps.privateNetwork.allow", openAllow, true) : null}
          {state === "allowed" ? button("settings.connectedApps.privateNetwork.change", openAllow, true) : null}
          {state === "not_in_force" && canAllow ? button("settings.connectedApps.privateNetwork.allowNew", openAllow, true) : null}
          {grant ? button("settings.connectedApps.privateNetwork.remove", openRemove, state === "not_in_force" && !canAllow) : null}
        </div>
      </>
    );
  }

  return (
    <ConnectedAppEditorSection
      sectionId="private-network"
      title={formatMessage({ id: "settings.connectedApps.privateNetwork.title" })}
      description={helperText(formatMessage({ id: "settings.connectedApps.privateNetwork.description" }), { why: "audience", about: "private network access" })}
      status={formatMessage({ id: STATUS[state] })}
    >
      <div className="contents" data-private-network={state}>{body}</div>

      {dialog?.kind === "allow" ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.title" })}
          message={(
            <div className="grid gap-3" data-private-network-dialog="allow">
              {dialog.changed ? (
                <Banner intent="warning" density="sm" data-private-network-changed-meanwhile="">
                  {helperText(formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.changed" }), { why: "consequence", about: "private network access" })}
                </Banner>
              ) : null}
              <div className="grid gap-1">
                <Text.Sans size="small" render={<p />}>{formatMessage({ id: "settings.connectedApps.privateNetwork.address" })}</Text.Sans>
                <Text.Mono size="code" render={<p />} className="break-all" data-private-network-dialog-origin="">{dialog.origin}</Text.Mono>
              </div>
              {/* raft-ui's Field parts, not FormField: a native textarea names its own message in aria-describedby. */}
              <Field invalid={Boolean(rangesError)}>
                <FieldLabel size="md" htmlFor={`${fieldId}-ranges`}>{formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.rangesLabel" })}</FieldLabel>
                <Textarea
                  id={`${fieldId}-ranges`}
                  value={rangesText}
                  onChange={handleRangesChange}
                  rows={3}
                  className="resize-none font-mono"
                  placeholder="100.64.0.0/10"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  data-invalid={Boolean(rangesError) || undefined}
                  aria-describedby={`${fieldId}-message`}
                  data-testid="private-network-ranges"
                />
                {rangesError ? (
                  <FieldError id={`${fieldId}-message`} role="alert" match data-testid="private-network-ranges-error">{rangesError}</FieldError>
                ) : (
                  <FieldDescription id={`${fieldId}-message`}>
                    {helperText(formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.rangesHint" }, { max: PRIVATE_NETWORK_GRANT_MAX_RANGES }), { why: "consequence", about: "private address ranges" })}
                  </FieldDescription>
                )}
              </Field>
              <DialogDescription data-testid="private-network-consequence">
                {helperText(formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.consequence" }, { origin: dialog.origin }), { why: "audience", about: "private network access" })}
              </DialogDescription>
            </div>
          )}
          plainMessage
          confirmLabel={formatMessage({ id: "settings.connectedApps.privateNetwork.dialog.confirm" })}
          confirmVariant="primary"
          size="md"
          layer={1}
          closeOnConfirm={false}
          finalFocus={actionRef}
          onConfirm={confirmAllow}
          onClose={closeDialog}
          confirmTestId="private-network-allow-confirm"
        />
      ) : null}
      {dialog?.kind === "remove" ? (
        <ConfirmDialog
          title={formatMessage({ id: "settings.connectedApps.privateNetwork.removeDialog.title" })}
          message={formatMessage({ id: "settings.connectedApps.privateNetwork.removeDialog.body" }, { app: appName })}
          confirmLabel={formatMessage({ id: "settings.connectedApps.privateNetwork.remove" })}
          confirmVariant="warning"
          size="sm"
          layer={1}
          finalFocus={actionRef}
          onConfirm={onRemove}
          onClose={closeDialog}
          confirmTestId="private-network-remove-confirm"
        />
      ) : null}
    </ConnectedAppEditorSection>
  );
}
