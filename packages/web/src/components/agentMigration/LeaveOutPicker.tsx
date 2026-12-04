import { useCallback, useId, useMemo, useState } from "react";
import type { ChangeEvent, KeyboardEvent } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  helperText,
} from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import type { ChoiceListItem } from "@botiverse/raft-ui/wip";
import type { AgentMigrationLeaveOutProblem } from "@botiverse/raft-shared";
import { formatMigrationSize } from "./errors";
import type { LeaveOutCandidate } from "./leaveOut";
import { readTypedLeaveOutPath } from "./leaveOut";

/**
 * "Don't move these paths" in the migration dialog, after a move over the size
 * limit (#wg-agent-migration:#26): the largest paths the failed move measured,
 * with their sizes, plus paths the person types; the chosen ones are `value`.
 * A standing rule (the agent's `.raftbackupignore.user`), and what it leaves
 * out stays on the source in its migration backup for 7 days: the copy says both.
 * Logic: ./leaveOut.
 */
export function LeaveOutPicker({
  candidates,
  sourceName,
  value,
  onValueChange,
  disabled,
}: {
  candidates: readonly LeaveOutCandidate[];
  /** The source computer, where what is left out stays (in its migration backup, 7 days). */
  sourceName: string;
  value: readonly string[];
  onValueChange: (value: string[]) => void;
  disabled?: boolean;
}) {
  const { formatMessage } = useIntl();
  const labelId = useId();
  const inputId = useId();
  // Typed paths stay listed (unchecked) once added, like the measured ones.
  const [typed, setTyped] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<AgentMigrationLeaveOutProblem | null>(null);

  const items = useMemo<ChoiceListItem[]>(() => {
    const measured = candidates.map((candidate): ChoiceListItem => ({
      value: candidate.path,
      label: <span className="font-mono">{candidate.path}</span>,
      searchText: candidate.path,
      meta: formatMessage({ id: "agent.migration.leaveOut.size" }, { size: formatMigrationSize(candidate.sizeBytes) }),
    }));
    const extra = typed
      .filter((path) => !candidates.some((candidate) => candidate.path === path))
      .map((path): ChoiceListItem => ({ value: path, label: <span className="font-mono">{path}</span>, searchText: path }));
    return [...measured, ...extra];
  }, [candidates, typed, formatMessage]);

  const handleDraftChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setDraft(event.target.value);
    setProblem(null);
  }, []);
  const add = useCallback(() => {
    if (!draft.trim()) return;
    const read = readTypedLeaveOutPath(draft);
    if ("problem" in read) {
      setProblem(read.problem);
      return;
    }
    setTyped((current) => (current.includes(read.path) ? current : [...current, read.path]));
    if (!value.includes(read.path)) onValueChange([...value, read.path]);
    setDraft("");
  }, [draft, value, onValueChange]);
  // Enter adds the path; it must not submit the dialog's form (start the move).
  const handleDraftKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    add();
  }, [add]);

  return (
    <div className="grid gap-3" data-testid="agent-migration-leave-out">
      <Field>
        <FieldLabel id={labelId}>{formatMessage({ id: "agent.migration.leaveOut.label" })}</FieldLabel>
        <FieldDescription>
          {helperText(formatMessage({ id: "agent.migration.leaveOut.description" }, { source: sourceName }), { why: "consequence", about: "migration" })}
        </FieldDescription>
        {items.length > 0 ? (
          <ChoiceList
            multiple
            aria-labelledby={labelId}
            items={items}
            value={value}
            onValueChange={onValueChange}
            disabled={disabled}
            searchLabel={formatMessage({ id: "agent.migration.leaveOut.search" })}
            clearSearchLabel={formatMessage({ id: "search.clearSearch" })}
          />
        ) : null}
      </Field>
      <Field invalid={problem !== null}>
        <FieldLabel htmlFor={inputId}>{formatMessage({ id: "agent.migration.leaveOut.typedLabel" })}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id={inputId}
            className="min-w-0 flex-1 font-mono"
            value={draft}
            onChange={handleDraftChange}
            onKeyDown={handleDraftKeyDown}
            placeholder={formatMessage({ id: "agent.migration.leaveOut.typedPlaceholder" })}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            data-testid="agent-migration-leave-out-input"
          />
          <Button type="button" variant="outline" size="md" onClick={add} disabled={disabled || !draft.trim()}>
            {formatMessage({ id: "agent.migration.leaveOut.add" })}
          </Button>
        </div>
        {problem ? (
          <FieldError match role="alert" data-testid="agent-migration-leave-out-error">
            {formatMessage({ id: problem === "always_moved" ? "agent.migration.leaveOut.alwaysMoved" : "agent.migration.leaveOut.invalid" })}
          </FieldError>
        ) : null}
      </Field>
    </div>
  );
}
