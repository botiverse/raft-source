import { ApiClient } from "../client";
import {
  AgentBootstrapError,
  loadAgentContext,
  type AgentContext,
} from "../auth/env";
import type { CliContinuationOptions } from "../commands/continuation/_runtime";
import type { CliIo } from "./io";
import { defaultCliIo } from "./io";
import { CliError, listedCliErrorCode } from "./errors";
import { outside, outsideOneLine } from "./outsideText";

export interface CommandContext {
  io: CliIo;
  env: NodeJS.ProcessEnv;
  /** The runtime's continuation options (tests): what a command that can pause runs with. */
  continuations?: CliContinuationOptions;
  /** The clock of local records that expire (a held artifact push), when a test sets one; else Date.now. */
  now?: () => number;
  /**
   * Set before the handler when the command's guidance was just printed and
   * it asks whether to run (CommandSpec.guidanceAsk): the handler asks before
   * it sends anything.
   */
  guidanceAsk?: boolean;
  loadAgentContext(): AgentContext;
  createApiClient(agentContext: AgentContext): ApiClient;
}

export interface CommandRuntimeOptions {
  io?: CliIo;
  env?: NodeJS.ProcessEnv;
  loadAgentContext?: (env?: NodeJS.ProcessEnv) => AgentContext;
  createApiClient?: (agentContext: AgentContext) => ApiClient;
  /** Commands that pause for an answer, and `cont` (commands/continuation): the table, store and clock (tests). */
  continuations?: CliContinuationOptions;
  /** The clock of local records that expire (a held artifact push): tests. */
  now?: () => number;
}

function bootstrapSuggestedNextAction(code: string): string | undefined {
  switch (code) {
    case "MISSING_AGENT_ID":
    case "MISSING_SERVER_URL":
    case "MISSING_TOKEN":
      return "Use a Raft profile with `raft --profile <slug> ...`; create one with `raft agent login --server <server-url> --agent <agent-id> --profile-slug <slug>`.";
    case "PROFILE_FILE_UNREADABLE":
    case "PROFILE_FILE_INVALID":
      return "Check the selected Raft profile, or recreate it with `raft agent login --server <server-url> --agent <agent-id> --profile-slug <slug>`.";
    case "TOKEN_FILE_UNREADABLE":
    case "TOKEN_FILE_EMPTY":
      return "Check the daemon-injected token file, or restart the Raft daemon so it can inject a fresh credential.";
    case "MISSING_AGENT_PROXY_URL":
    case "MISSING_AGENT_PROXY_TOKEN":
    case "MULTIPLE_AGENT_PROXY_TOKENS":
      return "Restart the Raft daemon so it can inject a complete local proxy environment, or remove the partial proxy env vars before retrying.";
    default:
      return undefined;
  }
}

export function createCommandContext(options: CommandRuntimeOptions = {}): CommandContext {
  const io = options.io ?? defaultCliIo();
  const env = options.env ?? process.env;
  const loadContext = options.loadAgentContext ?? loadAgentContext;
  const createApiClient = options.createApiClient ?? ((agentContext: AgentContext) => new ApiClient(agentContext));
  return {
    io,
    env,
    ...(options.continuations ? { continuations: options.continuations } : {}),
    ...(options.now ? { now: options.now } : {}),
    loadAgentContext() {
      try {
        return loadContext(env);
      } catch (err) {
        if (err instanceof AgentBootstrapError) {
          throw new CliError({
            code: listedCliErrorCode(err.code),
            // One sentence of Raft's around a path, an env value (RAFT_PROFILE) or what the file system said: shown on one line.
            message: outside`${outsideOneLine(err.message)}`,
            cause: err,
            suggestedNextAction: bootstrapSuggestedNextAction(err.code),
          });
        }
        throw err;
      }
    },
    createApiClient,
  };
}
