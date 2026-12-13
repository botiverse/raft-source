import { useId } from "react";
import type { ChangeEventHandler } from "react";
import { useIntl } from "react-intl";
import { Input, TextareaCounter, TextareaGroup, helperText } from "@botiverse/raft-ui";
import FormField from "../ui/FormField";
import { APP_WHEN_TO_USE_MAX_CODE_POINTS, countAppWhenToUseCharacters, isAppWhenToUseTooLong } from "@botiverse/raft-shared";

/**
 * When to use (the line agents get in their system prompt), at most APP_WHEN_TO_USE_MAX_CODE_POINTS. Its counter is
 * raft-ui's, as the editor's other limited fields (one-line description, what it keeps): raft-ui has none for a
 * one-line field, so the textarea's, in its group.
 */
export function AppWhenToUseField({ value, onChange }: { value: string; onChange: ChangeEventHandler<HTMLInputElement> }) {
  const { formatMessage } = useIntl();
  const id = useId();
  const invalid = isAppWhenToUseTooLong(value);
  const limit = APP_WHEN_TO_USE_MAX_CODE_POINTS;
  return (
    <FormField label={formatMessage({ id: "settings.connectedApps.whenToUseLabel" })} size="compact" hint={helperText(formatMessage({ id: "settings.connectedApps.whenToUseHint" }), { why: "audience", about: "when to use" })} error={invalid ? formatMessage({ id: "settings.connectedApps.whenToUseTooLong" }, { limit }) : undefined} optional>
      <TextareaGroup>
        <Input type="text" value={value} onChange={onChange} className="w-full"
          aria-invalid={invalid} aria-describedby={`${id}-count`}
          placeholder={formatMessage({ id: "settings.connectedApps.whenToUsePlaceholder" })} />
        <TextareaCounter id={`${id}-count`} count={countAppWhenToUseCharacters(value)} limit={limit} data-testid="app-editor-when-to-use-count" />
      </TextareaGroup>
    </FormField>
  );
}
