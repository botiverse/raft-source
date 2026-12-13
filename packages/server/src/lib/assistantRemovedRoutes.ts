export type RemovedAssistantAgentApiRoute = {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Under the agent API router (/internal/agent-api). */
  readonly path: string;
  readonly fullPath: string;
};

const AGENT_API_PREFIX = "/internal/agent-api";

function removed(method: RemovedAssistantAgentApiRoute["method"], path: string): RemovedAssistantAgentApiRoute {
  return { method, path, fullPath: `${AGENT_API_PREFIX}${path}` };
}

/**
 * The removed personal assistant's agent API routes (#proj-assistant:#41),
 * every one the shared contract declared before they left it: each is
 * registered to answer 410 assistant_removed (internalAgentApi.ts), and
 * authenticated as any agent API route (routeAuthPolicy.ts), so an
 * assistant's credential gets its 403 first. Old plugins still call them.
 */
export const REMOVED_ASSISTANT_AGENT_API_ROUTES: readonly RemovedAssistantAgentApiRoute[] = [
  removed("GET", "/assistant/owner-inbox"),
  removed("GET", "/assistant/owner-messages"),
  removed("GET", "/assistant/owner-artifact"),
  removed("POST", "/assistant/owner-artifact"),
  removed("POST", "/assistant/owner-artifact/as-owner"),
  removed("GET", "/assistant/owner-activity"),
  removed("GET", "/assistant/owner-resolve"),
  removed("GET", "/assistant/contact-rules"),
  removed("POST", "/assistant/contact-rules"),
  removed("DELETE", "/assistant/contact-rules/:ruleId"),
  removed("PUT", "/assistant/contact-settings"),
  removed("GET", "/assistant/owner-settings"),
  removed("PATCH", "/assistant/owner-settings"),
  removed("POST", "/assistant/contact-rules/import"),
  removed("POST", "/assistant/told"),
  removed("GET", "/assistant/told"),
  removed("POST", "/assistant/notify"),
  removed("POST", "/assistant/check-state/import"),
  removed("POST", "/assistant/send-as-owner"),
  removed("POST", "/assistant/forward-as-owner"),
  removed("GET", "/assistant/forward-targets"),
];
