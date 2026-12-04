/**
 * The Connect card's account choices (McpConnectCardAccountChoice), derived from the card's view
 * (`options`, RFC 087 §7.1). Pure, so the order and the first choice are testable on their own.
 */
import type { McpAccountKind, McpConnectionAuthorizationView, McpConnectionCardAccountOption } from "../settings/mcpApps/mcpAppApi";

/** One radio: an existing account, or a new sign-in of one kind. */
export type McpCardAccountChoice =
  | { key: string; type: "existing"; kind: McpAccountKind; option: McpConnectionCardAccountOption; allAgents: boolean }
  | { key: string; type: "new"; kind: McpAccountKind };

const NEW_PERSONAL = "new:personal";
const NEW_SHARED = "new:shared";

/** The choices this viewer has, in the card's order (personal, shared, new sign-ins). */
export function mcpCardAccountChoices(view: McpConnectionAuthorizationView): McpCardAccountChoice[] {
  const options = view.options;
  if (!options) return [];
  const oauth = (view.app?.authKind ?? "oauth") === "oauth";
  const choices: McpCardAccountChoice[] = [
    // Only the viewer's own accounts that work: the drawer also lists an expired one granted to the
    // Agent (to take it back), but here it would be a choice with nothing to do.
    ...options.personal.connections.filter((option) => option.status === "ready").map((option): McpCardAccountChoice => ({ key: option.connectionId, type: "existing", kind: "personal", option, allAgents: false })),
    ...(options.shared?.connections ?? []).map((option): McpCardAccountChoice => ({ key: option.connectionId, type: "existing", kind: "shared", option, allAgents: option.allAgents })),
  ];
  if (oauth && options.personal.canConnectPersonal) choices.push({ key: NEW_PERSONAL, type: "new", kind: "personal" });
  if (oauth && options.shared?.canConnectShared) choices.push({ key: NEW_SHARED, type: "new", kind: "shared" });
  return choices;
}

export function mcpCardChoiceUsable(choice: McpCardAccountChoice): boolean {
  return choice.type === "new" || choice.option.status === "ready";
}

/** The first choice: the viewer's own account, else the shared one the Agent uses or the default, else the first that works. */
export function initialMcpCardChoice(choices: McpCardAccountChoice[], view: McpConnectionAuthorizationView, agentId: string): string | null {
  const ready = choices.filter(mcpCardChoiceUsable);
  const personal = ready.find((choice) => choice.type === "existing" && choice.kind === "personal");
  if (personal) return personal.key;
  const used = ready.find((choice) => choice.type === "existing" && (choice.key === view.account?.connectionId || choice.option.agentIds.includes(agentId)));
  const fallback = ready.find((choice) => choice.type === "existing" && choice.allAgents);
  return (used ?? fallback ?? ready[0])?.key ?? null;
}
