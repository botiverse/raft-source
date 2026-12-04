import { createContext } from "react";
import type { CopyableAgentEnvVars } from "./copyAgentEnvVars";

export interface RuntimeEnvVarsCopySource {
  candidates: readonly CopyableAgentEnvVars[];
  computerName: string;
  /** Changes when the target Computer or runtime changes, clearing any previous copy status line. */
  resetKey: string;
}

export const RuntimeEnvVarsCopyContext = createContext<RuntimeEnvVarsCopySource | null>(null);
