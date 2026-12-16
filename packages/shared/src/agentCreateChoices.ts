// Create Agent choices for agents (#triage:#821): what the Create Agent dialog
// would offer, read-only, so an agent preparing an `agent:create` card can
// suggest a Computer and a runtime the dialog offers. The Server builds it
// (services/createAgentChoices.ts) from the same functions the dialog's routes
// call; this module holds what the Server, the CLI and the contract share.
//
// Two tiers, by the asking agent's OWN server role (never its creator's):
// - member tier (any role with `viewMachines`): the runtimes this server has
//   switched on, evaluated server-wide, each with the model and effort list
//   compiled into Raft for a runtime with a closed (static) catalog. Nothing
//   about any Computer and nothing this server configured: the same answer for
//   every member agent.
// - full tier (a role with `editMachines`, what the dialog's routes require of
//   anyone but the person who attached a Computer): adds each Computer's facts,
//   the runtimes on it and the models and efforts the dialog lists there, and,
//   with `createAgents`, the hosted (cloud) models.
// The answer never carries a machine id, hostname, OS, version, path, owner,
// attacher, account or usage field.

import { z } from "zod";
import { lazySchema } from "./lazySchema";

/** Live probes (`computer` and `runtime` both given) per asking agent in one window. */
export const AGENT_CREATE_CHOICES_PROBES_PER_AGENT = 6;
/** Live probes of one Computer in one window, whichever agents ask. */
export const AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER = 20;
/** The probe rate window: ten minutes. */
export const AGENT_CREATE_CHOICES_PROBE_WINDOW_SECONDS = 600;

/** A guest's agent (a role without `viewMachines`): nothing is listed. */
export const AGENT_CREATE_CHOICES_FORBIDDEN_CODE = "create_choices_forbidden";
/** One answer for a Computer that does not exist and one the agent may not see. */
export const AGENT_CREATE_CHOICES_COMPUTER_NOT_FOUND_CODE = "computer_not_found";
/** More than one Computer of this server has the name asked for; none is picked. */
export const AGENT_CREATE_CHOICES_COMPUTER_AMBIGUOUS_CODE = "computer_name_ambiguous";
/** A runtime id this server does not offer for new agents now. */
export const AGENT_CREATE_CHOICES_RUNTIME_NOT_OFFERED_CODE = "runtime_not_offered";

export const agentApiCreateChoicesQuerySchema = lazySchema("agentApiCreateChoicesQuerySchema", () => z.object({
  computer: z.string().trim().min(1).max(200).optional()
    .describe("Only this Computer, by its exact name. With `runtime` too, the Computer is asked for that runtime's models now (owner/admin agents only; rate-limited)."),
  runtime: z.string().trim().min(1).max(40).optional()
    .describe("Only this runtime id (for example claude or codex)."),
}).passthrough());

export const agentCreateChoiceModelSchema = lazySchema("agentCreateChoiceModelSchema", () => z.object({
  id: z.string(),
  label: z.string(),
  /** The reasoning efforts the dialog offers for this model; absent: no effort picker. */
  efforts: z.array(z.string()).optional(),
  defaultEffort: z.string().optional(),
}).strict());

export const agentCreateChoiceServerRuntimeSchema = lazySchema("agentCreateChoiceServerRuntimeSchema", () => z.object({
  id: z.string(),
  displayName: z.string(),
  /**
   * The model list compiled into Raft for a runtime whose catalog is closed
   * (static); null when the runtime's models come from each Computer.
   */
  staticModels: z.array(agentCreateChoiceModelSchema).nullable(),
}).strict());

export const agentCreateChoiceModelGroupSchema = lazySchema("agentCreateChoiceModelGroupSchema", () => z.object({
  /** The field this group's list depends on and its value (Claude Code's provider); absent: one list. */
  when: z.object({ field: z.string(), value: z.string() }).strict().optional(),
  defaultModel: z.string().optional(),
  models: z.array(agentCreateChoiceModelSchema),
}).strict());

export const AGENT_CREATE_CHOICE_MODEL_STATES = ["live", "cached", "not_cached", "unavailable"] as const;

export const agentCreateChoiceModelListSchema = lazySchema("agentCreateChoiceModelListSchema", () => z.object({
  /**
   * live: the Computer answered now. cached: its last answer (`fetchedAt`).
   * not_cached: nobody asked it recently, so only the bundled list (if any) is
   * shown. unavailable: it could not be read (`reason`).
   */
  state: z.enum(AGENT_CREATE_CHOICE_MODEL_STATES),
  fetchedAt: z.string().optional(),
  reason: z.string().optional(),
  groups: z.array(agentCreateChoiceModelGroupSchema),
}).strict());

export const agentCreateChoiceComputerRuntimeSchema = lazySchema("agentCreateChoiceComputerRuntimeSchema", () => z.object({
  id: z.string(),
  selectable: z.boolean(),
  /** Why the dialog does not offer it on this Computer. */
  reason: z.enum(["not_installed", "update_required"]).nullable(),
  /** null: not read (not selectable, or the Computer is offline). */
  models: agentCreateChoiceModelListSchema.nullable(),
}).strict());

export const agentCreateChoiceComputerSchema = lazySchema("agentCreateChoiceComputerSchema", () => z.object({
  name: z.string(),
  description: z.string().nullable(),
  online: z.boolean(),
  runtimes: z.array(agentCreateChoiceComputerRuntimeSchema),
}).strict());

export const agentCreateChoiceHostedSchema = lazySchema("agentCreateChoiceHostedSchema", () => z.object({
  /** false: this server has no hosted (cloud) agents, or the provider could not be read. */
  available: z.boolean(),
  models: z.array(z.object({ id: z.string(), label: z.string() }).strict()),
  defaultModel: z.string().nullable(),
  /** An administrator decides the model; a card cannot suggest one. */
  locked: z.boolean(),
}).strict());

export const agentApiCreateChoicesResponseSchema = lazySchema("agentApiCreateChoicesResponseSchema", () => z.object({
  tier: z.enum(["member", "full"]),
  /** Runtimes this server offers for new agents (server-wide switches). */
  runtimes: z.array(agentCreateChoiceServerRuntimeSchema),
  /** Full tier only; null for the member tier. */
  computers: z.array(agentCreateChoiceComputerSchema).nullable(),
  /** Agents whose role may create agents only; null otherwise. */
  hosted: agentCreateChoiceHostedSchema.nullable(),
}).strict());

export type AgentApiCreateChoicesQuery = z.infer<typeof agentApiCreateChoicesQuerySchema>;
export type AgentCreateChoiceModel = z.infer<typeof agentCreateChoiceModelSchema>;
export type AgentCreateChoiceServerRuntime = z.infer<typeof agentCreateChoiceServerRuntimeSchema>;
export type AgentCreateChoiceModelGroup = z.infer<typeof agentCreateChoiceModelGroupSchema>;
export type AgentCreateChoiceModelList = z.infer<typeof agentCreateChoiceModelListSchema>;
export type AgentCreateChoiceComputerRuntime = z.infer<typeof agentCreateChoiceComputerRuntimeSchema>;
export type AgentCreateChoiceComputer = z.infer<typeof agentCreateChoiceComputerSchema>;
export type AgentCreateChoiceHosted = z.infer<typeof agentCreateChoiceHostedSchema>;
/** What the Server sends, checked by the Server before sending (closed: the allow-list). */
export type AgentApiCreateChoicesEmit = z.infer<typeof agentApiCreateChoicesResponseSchema>;

/*
 * What a client accepts (the contract's response schema). Open where the strict
 * emit schema is closed, so a value or field a newer Server adds never breaks an
 * older CLI: unknown keys pass through, and `tier`, a model list's `state` and a
 * runtime's `reason` are any string (the formatter prints an unknown one as sent).
 */
const readModelSchema = lazySchema("agentCreateChoiceModelReadSchema", () => z.object({
  id: z.string(),
  label: z.string(),
  efforts: z.array(z.string()).optional(),
  defaultEffort: z.string().optional(),
}).passthrough());

const readModelListSchema = lazySchema("agentCreateChoiceModelListReadSchema", () => z.object({
  state: z.string(),
  fetchedAt: z.string().optional(),
  reason: z.string().optional(),
  groups: z.array(z.object({
    when: z.object({ field: z.string(), value: z.string() }).passthrough().optional(),
    defaultModel: z.string().optional(),
    models: z.array(readModelSchema),
  }).passthrough()),
}).passthrough());

export const agentApiCreateChoicesReadResponseSchema = lazySchema("agentApiCreateChoicesReadResponseSchema", () => z.object({
  tier: z.string(),
  runtimes: z.array(z.object({
    id: z.string(),
    displayName: z.string(),
    staticModels: z.array(readModelSchema).nullable(),
  }).passthrough()),
  computers: z.array(z.object({
    name: z.string(),
    description: z.string().nullable(),
    online: z.boolean(),
    runtimes: z.array(z.object({
      id: z.string(),
      selectable: z.boolean(),
      reason: z.string().nullable(),
      models: readModelListSchema.nullable(),
    }).passthrough()),
  }).passthrough()).nullable(),
  hosted: z.object({
    available: z.boolean(),
    models: z.array(z.object({ id: z.string(), label: z.string() }).passthrough()),
    defaultModel: z.string().nullable(),
    locked: z.boolean(),
  }).passthrough().nullable(),
}).passthrough());

export type AgentApiCreateChoicesResponse = z.infer<typeof agentApiCreateChoicesReadResponseSchema>;
export type AgentCreateChoiceModelRead = z.infer<typeof readModelSchema>;
export type AgentCreateChoiceModelListRead = z.infer<typeof readModelListSchema>;
