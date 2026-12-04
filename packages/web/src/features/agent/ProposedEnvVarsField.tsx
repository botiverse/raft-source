import { useCallback, useId } from "react";
import type { ChangeEvent } from "react";
import { useIntl } from "react-intl";
import { Checkbox, Field, FieldDescription, FieldItem, FieldLabel, Input, helperText } from "@botiverse/raft-ui";
import { RuntimeEnvVarsField } from "../../components/agent/RuntimeConfigFields";
import type { EnvVarEntry } from "../../components/agent/RuntimeConfigFields";
import type { ProposedConfigDirectory, ProposedEnvVars } from "./proposedEnvVars";

/**
 * A Create agent card's `suggestedEnvVars`, open in the dialog (never folded
 * under Advanced) with every name and value, labelled as the sending agent's
 * proposal. The person edits or removes each; what is left here is what the
 * create request sends (proposedEnvVars.ts proposedEnvVarsForSubmit), nothing else from the card.
 * Ordinary rows are the dialog's own environment variable editor; a config
 * directory gets its own unticked row with a warning naming the proposer.
 */
export function ProposedEnvVarsField({ proposal, onChange, proposer }: {
  proposal: ProposedEnvVars;
  onChange: (proposal: ProposedEnvVars) => void;
  /** The agent that prepared the card, by name; absent when this viewer cannot see it. */
  proposer: string | undefined;
}) {
  const { formatMessage } = useIntl();
  const handleRowsChange = useCallback((rows: EnvVarEntry[]) => onChange({ ...proposal, rows }), [onChange, proposal]);
  const handleDirectoryChange = useCallback((index: number, next: ProposedConfigDirectory) => {
    const configDirectories = [...proposal.configDirectories];
    configDirectories[index] = next;
    onChange({ ...proposal, configDirectories });
  }, [onChange, proposal]);
  return (
    <div data-testid="create-agent-proposed-env-vars">
      <RuntimeEnvVarsField
        label={formatMessage({ id: "agent.runtimeConfig.envVars" })}
        hint={proposer
          ? formatMessage({ id: "agent.create.proposedEnvVarsBy" }, { agent: proposer })
          : formatMessage({ id: "agent.create.proposedEnvVars" })}
        entries={proposal.rows}
        onChange={handleRowsChange}
      />
      {proposal.configDirectories.map((directory, index) => (
        <ProposedConfigDirectoryRow
          key={directory.key}
          index={index}
          directory={directory}
          proposer={proposer}
          onChange={handleDirectoryChange}
        />
      ))}
    </div>
  );
}

function ProposedConfigDirectoryRow({ index, directory, proposer, onChange }: {
  index: number;
  directory: ProposedConfigDirectory;
  proposer: string | undefined;
  onChange: (index: number, next: ProposedConfigDirectory) => void;
}) {
  const { formatMessage } = useIntl();
  const id = useId();
  const handleTick = useCallback((ticked: boolean) => onChange(index, { ...directory, ticked }), [directory, index, onChange]);
  const handleValue = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => onChange(index, { ...directory, value: event.target.value }),
    [directory, index, onChange],
  );
  return (
    <Field className="mt-3" data-testid="create-agent-proposed-config-dir">
      <FieldItem>
        <Checkbox id={id} checked={directory.ticked} onCheckedChange={handleTick} />
        <div className="min-w-0 flex-1 stack-y-1">
          <FieldLabel htmlFor={id}><code>{directory.key}</code></FieldLabel>
          <Input
            value={directory.value}
            onChange={handleValue}
            aria-label={formatMessage({ id: "agent.create.proposedConfigDirValue" }, { name: directory.key })}
          />
          <FieldDescription>
            {helperText(
              proposer
                ? formatMessage({ id: "agent.create.proposedConfigDirBy" }, { agent: proposer })
                : formatMessage({ id: "agent.create.proposedConfigDir" }),
              { why: "audience", about: "config directory" },
            )}
          </FieldDescription>
        </div>
      </FieldItem>
    </Field>
  );
}
