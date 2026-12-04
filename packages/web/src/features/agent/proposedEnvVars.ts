import { isConfigDirectoryEnvVarName } from "@botiverse/raft-shared";
import type { EnvVarEntry } from "../../components/agent/RuntimeConfigFields";

/**
 * A proposed config directory (CODEX_HOME and the like): sent only once the
 * person ticks it, since whatever is configured there runs as the new agent
 * (Tenny, #wg-ax:#54).
 */
export interface ProposedConfigDirectory {
  key: string;
  value: string;
  ticked: boolean;
}

/** A card's proposed variables as the dialog edits them. */
export interface ProposedEnvVars {
  /** Ordinary variables: sent as they stand unless the person removes them. */
  rows: EnvVarEntry[];
  /** Config directories: shown unticked with a warning. */
  configDirectories: ProposedConfigDirectory[];
}

/** A card's variables as the dialog's editable proposal: config directories apart, unticked. */
export function proposedEnvVarEntries(envVars: Readonly<Record<string, string>> | undefined): ProposedEnvVars {
  const proposal: ProposedEnvVars = { rows: [], configDirectories: [] };
  for (const [key, value] of Object.entries(envVars ?? {})) {
    if (isConfigDirectoryEnvVarName(key)) proposal.configDirectories.push({ key, value, ticked: false });
    else proposal.rows.push({ key, value });
  }
  return proposal;
}

/**
 * The create request's `formValues.envVars`: the proposed rows the person
 * kept (blank names dropped) and the config directories they ticked, under
 * what they typed into the runtime form's own Environment variables field,
 * which wins on the same name.
 */
export function proposedEnvVarsForSubmit(proposal: ProposedEnvVars, formEnvVars: unknown): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const entry of proposal.rows) {
    const key = entry.key.trim();
    if (key) merged[key] = entry.value;
  }
  for (const directory of proposal.configDirectories) {
    if (directory.ticked) merged[directory.key] = directory.value;
  }
  if (formEnvVars && typeof formEnvVars === "object" && !Array.isArray(formEnvVars)) {
    for (const [key, value] of Object.entries(formEnvVars)) {
      if (typeof value === "string") merged[key] = value;
    }
  }
  return merged;
}
