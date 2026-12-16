// `raft ui guide` → GET /internal/agent-api/ui/guide (#proj-chat:#74,
// docs/contracts/message-gen-ui.md "Agent guidance").
//
// What an agent reads before its first view: when to send one, then how to
// write one. The Server writes the text (it holds the registry a view is
// checked against) and answers only where it takes views; this command prints
// it unchanged, as `raft manual get` prints a Manual page. Hidden: `--help`
// is the same for every Server, and the feature is on per Server. The prompt
// names this command where it is.

import type { Command } from "commander";
import { isRouteMissing } from "@botiverse/raft-shared/src/agentCliSurface";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { apiFailureError } from "../_apiFailure";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { cliError } from "../../core/errors";
import { adoptCliReplyText, writeText } from "../../core/renderer";

/** A Server that takes no views (its flag is off, or it is older than the feature) answers as for a route it does not have. */
export const UI_GUIDE_UNAVAILABLE = "This Server has no guide for views: it does not take --ui.";
/** The next step of a reader, not a sender: nothing was being sent. */
export const UI_GUIDE_UNAVAILABLE_NEXT_STEP = "send messages as text here, without --ui";

/**
 * Whether the answer is that of a Server without the feature: the 404 of a
 * route that isn't there (what a Server answers while its flag is off; shared
 * isRouteMissing), or, from a Server older than the routes, the agent API's
 * 401 for a path it has no policy for.
 */
export function serverHasNoViews(res: { status: number; errorCode?: string | null }): boolean {
  return isRouteMissing(res.status, res.errorCode) || (res.status === 401 && res.errorCode === "auth_policy_unregistered_path");
}

export const uiGuideCommand = defineCommand(
  {
    name: "guide",
    description: "Read the guide for views in a message",
    hidden: true,
  },
  async (ctx) => {
    const client = ctx.createApiClient(ctx.loadAgentContext());
    const res = await createAgentApiSurfaceClient(client).ui.guide();
    if (!res.ok) {
      if (serverHasNoViews(res)) {
        throw cliError(undefined, UI_GUIDE_UNAVAILABLE, { retryable: false, suggestedNextAction: UI_GUIDE_UNAVAILABLE_NEXT_STEP });
      }
      throw apiFailureError(res, undefined);
    }
    const text = res.data?.text;
    if (typeof text !== "string" || text.trim().length === 0) {
      throw cliError(undefined, "The Server answered without the guide's text.", { retryable: true });
    }
    // The Server's own text for the agent, unchanged (the Manual page's seam: knowledge/get.ts).
    writeText(ctx.io, adoptCliReplyText(text.endsWith("\n") ? text : `${text}\n`));
  },
);

export function registerUiGuideCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, uiGuideCommand, runtimeOptions);
}
