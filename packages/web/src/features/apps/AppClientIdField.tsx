import { Button, Input, InputGroup, InputGroupAddon, InputGroupInput, helperText } from "@botiverse/raft-ui";
import { Check, Copy } from "lucide-react";
import { useCallback, useId } from "react";
import type { ChangeEvent } from "react";
import { useIntl } from "react-intl";
import FormField from "../../components/ui/FormField";
import Tooltip from "../../components/ui/Tooltip";
import { useCopyText } from "../../hooks/useCopyText";

/**
 * The App editor's Client ID. In the editor dialog (an App not installed
 * here) a plain field on its Profile; on an App built here's
 * Sign-in and permissions tab (v33 E2 app-ff-signin) with Copy inside it,
 * beside its client secret. Its own Server may change it (RFC 084), where
 * the hint says so; else it is shown, not edited.
 */
export function AppClientIdField({ value, onChange, keyState, copyValue = null }: {
  value: string;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  /** One its own Server may change, or one it can't (listed, official, in review). */
  keyState: "editable" | "locked";
  /** The saved ID, copied by Copy inside the field (an App built here's tab): a typed, unsaved one doesn't work yet. Null: no Copy. */
  copyValue?: string | null;
}) {
  const { formatMessage } = useIntl();
  const inputId = useId();
  const disabled = keyState === "locked";
  const hint = keyState === "editable"
    ? helperText(formatMessage({ id: "settings.connectedApps.clientIdEditHint" }), { why: "consequence", about: "Client ID" })
    : helperText(formatMessage({ id: "settings.connectedApps.clientIdLockedHint" }), { why: "recovery", about: "Client ID" });
  const { copied, copyText } = useCopyText({ resetKey: copyValue });
  const handleCopy = useCallback(() => {
    // A failed copy leaves the button as it was (no "Copied"); the ID stays selectable in the field.
    if (copyValue) copyText(copyValue).catch(() => {});
  }, [copyText, copyValue]);
  const label = formatMessage({ id: "settings.connectedApps.clientIdLabel" });
  const copyLabel = formatMessage({ id: copied ? "settings.connectedApps.copied" : "apps.detail.own.clientId.copy" });
  return (
    <FormField label={label} hint={hint} htmlFor={inputId}>
      {copyValue !== null ? (
        <InputGroup>
          <InputGroupInput
            id={inputId}
            type="text"
            value={value}
            onChange={onChange}
            className="font-mono"
            disabled={disabled}
            data-testid="connected-app-client-id-input"
          />
          <InputGroupAddon align="inline-end">
            <Tooltip content={copyLabel}>
              <Button type="button" variant="ghost" size="icon-xs" onClick={handleCopy} disabled={!copyValue} aria-label={copyLabel} data-testid="connected-app-client-id-copy">
                {copied ? <Check /> : <Copy />}
              </Button>
            </Tooltip>
          </InputGroupAddon>
        </InputGroup>
      ) : (
        <Input
          id={inputId}
          type="text"
          value={value}
          onChange={onChange}
          className="w-full font-mono"
          disabled={disabled}
          data-testid="connected-app-client-id-input"
        />
      )}
    </FormField>
  );
}
