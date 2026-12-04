import { SelectItem, SelectItemDescription, SelectItemIndicator, SelectItemText, helperText } from "@botiverse/raft-ui";

export type SelectOption = {
  value: string;
  label: string;
  /** A note someone wrote about the option, such as a computer's description ("my laptop, don't use"). */
  description?: string;
  disabled?: boolean;
};

export function SelectOptionItems({ options }: { options: readonly SelectOption[] }) {
  return options.map((option) => (
    <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
      <SelectItemText>{option.label}</SelectItemText>
      <SelectItemIndicator />
      {option.description ? (
        // The owner's note on the computer, plain text shown whole: it wraps, never cut (#triage:#620).
        <SelectItemDescription data-testid={`create-agent-computer-description-${option.value}`}>
          {helperText(option.description, { why: "audience", about: "computer" })}
        </SelectItemDescription>
      ) : null}
    </SelectItem>
  ));
}

/**
 * The chosen computer's note, as the Computer field's hint. The closed field shows only the name,
 * and an agent:create card can lock it to one computer (#triage:#620), so the note is repeated
 * under the field: plain text, shown whole. StableField's message row is a min-height row, not a
 * fixed one, so a long note wraps and the field grows by its extra lines.
 */
export function ComputerNoteHint({ note }: { note: string }) {
  return (
    <span className="block wrap-anywhere" data-testid="create-agent-selected-computer-description">
      {note}
    </span>
  );
}
