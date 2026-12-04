/**
 * Which of a Server's agents an installed App may reach (#proj-apps:#102).
 *
 * - `all`: every listed agent, the App asking is approved on the spot unless a
 *   person turned the App off for that agent (today's behaviour, and every
 *   existing installation's).
 * - `selected`: only the agents a person turned on, which means the agent has
 *   an active grant for the App. Nobody else is granted without a person.
 *
 * An installation's mode is the installer's choice. An App declares the one
 * it suggests (`agent_access_default`): only a preselection on the install
 * page, never a permission, so changing it reaches new installations only.
 */
export const APP_AGENT_ACCESS_MODES = ["all", "selected"] as const;

export type AppAgentAccessMode = (typeof APP_AGENT_ACCESS_MODES)[number];

export const DEFAULT_APP_AGENT_ACCESS_MODE: AppAgentAccessMode = "all";

/** Exactly `all` or `selected`. */
export function isAppAgentAccessMode(value: unknown): value is AppAgentAccessMode {
  return typeof value === "string" && (APP_AGENT_ACCESS_MODES as readonly string[]).includes(value);
}

/**
 * How a reader takes a stored mode: only exactly `all` is `all`, anything else
 * (a value a later release wrote, a damaged row) is `selected`, the narrower
 * one. The database CHECK keeps other values out; this is the fallback.
 */
export function readAppAgentAccessMode(value: unknown): AppAgentAccessMode {
  return value === "all" ? "all" : "selected";
}
