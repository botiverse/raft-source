/**
 * Which account ONE Agent uses for an MCP App, as the agent profile's Apps drawer offers it while
 * the Server flag `mcp_personal_accounts` is on (RFC 087 §6, §7.1; design D2 `agent-change`). Pure,
 * derived from the viewer-scoped `connection-authorization` view (`options`, `account`, `binding`),
 * so the choices, the first one and what saving writes are testable on their own.
 *
 * Who may do what is the server's (§6); this only lists it:
 * - Which shared account an Agent uses (a pin, or back to the default) is the admins' alone
 *   (`managed_mcp_pin_forbidden` otherwise): only a server manager gets the shared accounts as
 *   choices. Anyone else gets one "Team account" row that never names a Connection: it is
 *   whatever the admins set, chosen only to stop using the viewer's own account.
 * - A personal account is given only by its owner: the viewer's own ready accounts are choices;
 *   someone else's account in use is shown, never offered, and while it is in use no shared choice
 *   changes what the Agent uses (the personal account comes first).
 * - A personal grant never overrides an explicit off (§5.1): when the Agent has the App off, every
 *   save also turns it on (`enabled: true`), which only the Agent's creator or an admin may do. An
 *   observer then gets nothing to choose. (The drawer opens only for those two and only for an App
 *   the Agent has, so this guards a stale view.)
 * - A shared choice always says `enabled: true` when the viewer may: an Agent that has the App only
 *   through a personal grant (an App the server hasn't vouched for, no assignment row) would
 *   otherwise get a new row written as off the moment it is moved to a shared account (the server
 *   defaults a new row to its auto-grant rule), as the Connect card does.
 */
import type { McpAccountKind, McpConnectionAuthorizationView, McpConnectionCardAccountOption, McpConnectionCardOptions } from "../settings/mcpApps/mcpAppApi";

/** A shared account as a server manager gets it (with who signed it in). */
type McpSharedAccountOption = NonNullable<McpConnectionCardOptions["shared"]>["connections"][number];

export type McpAgentAccountChoice =
  /** Server manager: the App's default ("All agents") account; the Agent follows it (`connectionId: null`). */
  | { key: "default"; type: "default"; option: McpSharedAccountOption }
  /** Server manager: another shared account; the Agent is pinned to it. */
  | { key: string; type: "pin"; option: McpSharedAccountOption }
  /** Anyone else: the shared account the admins set (never named, never written). */
  | { key: "shared"; type: "shared" }
  /** The viewer's own ready account: given to this Agent. */
  | { key: string; type: "personal"; option: McpConnectionCardAccountOption }
  /** Someone else's own account the Agent uses now: shown, not offered. */
  | { key: "current"; type: "current" }
  /** A new sign-in of one kind, given to this Agent by the callback. */
  | { key: string; type: "new"; kind: McpAccountKind };

export type McpAgentAccountStep =
  | { type: "assignment"; body: { connectionId?: string | null; enabled?: true } }
  | { type: "give"; connectionId: string }
  /** Takes this Agent off the viewer's own account and nothing else (one atomic write, even once its sign-in ran out). */
  | { type: "takeBack"; connectionId: string };

export interface McpAgentAccountModel {
  choices: McpAgentAccountChoice[];
  initial: string | null;
  /** May turn the App on for the Agent (its creator or an admin), needed for any save while it is off. */
  canEnable: boolean;
  /** May choose a shared account (a server manager). */
  canPin: boolean;
  /** The viewer's own account given to the Agent, if any (from the grants, not admission: it is null while the App is off). */
  ownCurrent: McpConnectionCardAccountOption | null;
  /** Someone else's own account is what the Agent uses now. */
  otherPersonalCurrent: boolean;
}

const PIN_PREFIX = "pin:";
const PERSONAL_PREFIX = "personal:";
const NEW_PERSONAL = "new:personal";
const NEW_SHARED = "new:shared";

export function mcpAgentAccountModel(
  view: McpConnectionAuthorizationView,
  input: { agentId: string; viewerUserId: string | null; isOff: boolean },
): McpAgentAccountModel {
  const options = view.options ?? { personal: { connections: [], canConnectPersonal: false } };
  const account = view.account ?? null;
  const oauth = (view.app?.authKind ?? "oauth") === "oauth";
  const canPin = view.viewerRole === "server_manager" && options.shared !== undefined;
  const canEnable = view.viewerRole !== "observer";
  const ownCurrent = options.personal.connections.find((option) => option.agentIds.includes(input.agentId)) ?? null;
  const otherPersonalCurrent = account?.kind === "personal" && ownCurrent === null
    && !(input.viewerUserId !== null && account.ownerUserId === input.viewerUserId);

  const choices: McpAgentAccountChoice[] = [];
  if (canPin) {
    for (const option of options.shared!.connections) {
      choices.push(option.allAgents
        ? { key: "default", type: "default", option }
        : { key: `${PIN_PREFIX}${option.connectionId}`, type: "pin", option });
    }
  } else {
    choices.push({ key: "shared", type: "shared" });
  }
  if (otherPersonalCurrent) choices.push({ key: "current", type: "current" });
  for (const option of options.personal.connections) {
    choices.push({ key: `${PERSONAL_PREFIX}${option.connectionId}`, type: "personal", option });
  }
  if (oauth && options.personal.canConnectPersonal) choices.push({ key: NEW_PERSONAL, type: "new", kind: "personal" });
  if (oauth && canPin && options.shared!.canConnectShared) choices.push({ key: NEW_SHARED, type: "new", kind: "shared" });

  return { choices, initial: initialChoice(view, choices, { isOff: input.isOff, canPin, ownCurrent, otherPersonalCurrent }), canEnable, canPin, ownCurrent, otherPersonalCurrent };
}

function initialChoice(
  view: McpConnectionAuthorizationView,
  choices: McpAgentAccountChoice[],
  ctx: { isOff: boolean; canPin: boolean; ownCurrent: McpConnectionCardAccountOption | null; otherPersonalCurrent: boolean },
): string | null {
  // Off: nothing is in use, so nothing is preselected; whatever is chosen also turns it on.
  if (ctx.isOff) return null;
  if (ctx.ownCurrent) return `${PERSONAL_PREFIX}${ctx.ownCurrent.connectionId}`;
  if (ctx.otherPersonalCurrent) return "current";
  if (view.account?.kind !== "shared") return null;
  if (!ctx.canPin) return "shared";
  const has = (key: string) => choices.some((choice) => choice.key === key);
  if (!view.binding.present) return has("default") ? "default" : null;
  const pinned = view.binding.connectionId;
  if (!pinned) return null;
  const pinKey = `${PIN_PREFIX}${pinned}`;
  // Pinned to the default account itself: nothing is preselected, so following the default (which
  // unpins it) stays a change the admin can save.
  return has(pinKey) ? pinKey : null;
}

/** Why a choice can't be picked now, or null. Reasons are words on the row (R34). */
export type McpAgentAccountBlock = "notReady" | "ownerFirst" | "noShared" | "cannotEnable" | "sharedBroken" | "noChange";

export function mcpAgentAccountBlock(
  choice: McpAgentAccountChoice,
  model: McpAgentAccountModel,
  view: McpConnectionAuthorizationView,
  isOff: boolean,
): McpAgentAccountBlock | null {
  if (choice.type === "current") return null;
  if (isOff && !model.canEnable) return "cannotEnable";
  const sharedChoice = choice.type === "default" || choice.type === "pin" || choice.type === "shared" || (choice.type === "new" && choice.kind === "shared");
  // Someone else's own account comes first: no shared choice would change what the Agent uses.
  if (sharedChoice && model.otherPersonalCurrent) return "ownerFirst";
  // The one the Agent has now stays a plain row even when it no longer works: it is only where the
  // viewer starts from (Save stays off on it), and the row says why.
  if ((choice.type === "default" || choice.type === "pin" || choice.type === "personal") && choice.option.status !== "ready" && choice.key !== model.initial) return "notReady";
  if (choice.type === "shared" && view.viewerRole !== "observer" && model.ownCurrent === null) {
    // Nothing of the viewer's to take back: the row would only keep the shared account the Agent
    // can't use. (An observer is told nothing about shared accounts, so it isn't judged by them.)
    const defaultCandidate = view.candidates.find((candidate) => candidate.isServerDefault);
    if (view.binding.present) {
      if (!view.account && !isOff) return "sharedBroken";
    } else if (!defaultCandidate) {
      return "noShared";
    } else if (defaultCandidate.status !== "ready") {
      return "notReady";
    }
  }
  // A choice that would write nothing is never offered as one (Save would stay off with no reason).
  if (choice.type !== "new" && choice.key !== model.initial && mcpAgentAccountSteps(choice, model, { agentId: "", isOff }).length === 0) return "noChange";
  return null;
}

/**
 * What saving an existing choice writes, in order (empty: nothing to save). A shared choice is
 * written first and the viewer's own account taken back after, so a refused write leaves the Agent
 * on the account it had.
 */
export function mcpAgentAccountSteps(choice: McpAgentAccountChoice, model: McpAgentAccountModel, input: { agentId: string; isOff: boolean }): McpAgentAccountStep[] {
  // A shared choice turns the App on whenever the viewer may (see the module comment).
  const enable = model.canEnable || input.isOff ? { enabled: true as const } : {};
  const takeBack: McpAgentAccountStep[] = model.ownCurrent ? [{ type: "takeBack", connectionId: model.ownCurrent.connectionId }] : [];
  switch (choice.type) {
    case "default":
      return [{ type: "assignment", body: { connectionId: null, ...enable } }, ...takeBack];
    case "pin":
      return [{ type: "assignment", body: { connectionId: choice.option.connectionId, ...enable } }, ...takeBack];
    case "shared":
      // Never names a Connection: the admins' choice stays as it is.
      return [...(model.canEnable || input.isOff ? [{ type: "assignment" as const, body: { enabled: true as const } }] : []), ...takeBack];
    case "personal":
      return [{ type: "give", connectionId: choice.option.connectionId }, ...(input.isOff ? [{ type: "assignment" as const, body: { enabled: true as const } }] : [])];
    default:
      return [];
  }
}

/** What follows a new sign-in the callback gave this Agent: the App turned on, and the viewer's own account taken back for a new shared one. */
export function mcpAgentAccountAfterSignIn(kind: McpAccountKind, model: McpAgentAccountModel, input: { agentId: string; isOff: boolean }): McpAgentAccountStep[] {
  return [
    // The callback's pin writes a new assignment row as off for an App the server hasn't vouched for.
    ...(input.isOff || (kind === "shared" && model.canEnable) ? [{ type: "assignment" as const, body: { enabled: true as const } }] : []),
    ...(kind === "shared" && model.ownCurrent ? [{ type: "takeBack" as const, connectionId: model.ownCurrent.connectionId }] : []),
  ];
}
