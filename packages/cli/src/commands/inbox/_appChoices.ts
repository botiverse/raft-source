// An agent's own choices about an App's notices (#proj-apps:#101, RFC 081
// §15.6): `raft thread follow|unfollow --target "app:<app>/<ref>"`
// (POST /internal/agent-api/inbox/app-follow) and
// `raft inbox mute|unmute --target "app:<app>" [--category <id>]`
// (POST /internal/agent-api/inbox/app-mute). The Server resolves the App and
// refuses what it can't take (packages/server/src/routes/agentAppNotificationChoicesRoutes.ts);
// its sentence and next step are printed as it sent them.

import type { ApiResponse } from "../../client";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import type { CommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeText, NL } from "../../core/renderer";
import { apiFailureError } from "../_apiFailure";
import { formatAppMuted, formatAppTopicFollowed } from "./_format";

const LIST_ITEMS = "raft inbox check lists your items and their app: targets.";

/** An App item target, `app:<app>` or `app:<app>/<ref>`, as the inbox lists it (lower case, as the Server reads it). */
export function isAppTarget(target: string): boolean {
  return target.trim().startsWith("app:");
}

/**
 * The Server's refusal as it sent it: its sentence and its next step. Only a
 * refusal that came without a step (an older Server) gets the one generic step,
 * the list of items; a 5xx keeps none, and a 429 says how long to wait
 * (apiFailureError).
 */
function appChoiceFailure(res: ApiResponse<unknown>): CliError {
  const step = res.suggestedNextAction ?? (res.status < 500 ? LIST_ITEMS : undefined);
  return apiFailureError(res, undefined, step ? { suggestedNextAction: step } : {});
}

/** `raft thread follow|unfollow` of an App Topic. */
export async function runAppTopicFollow(ctx: CommandContext, target: string, following: boolean): Promise<void> {
  const agentContext = ctx.loadAgentContext();
  const agentApi = createAgentApiSurfaceClient(ctx.createApiClient(agentContext));
  const request = { target: target.trim(), following };
  const res = await agentApi.inbox.appFollow(request);
  if (!res.ok) throw appChoiceFailure(res);
  if (!res.data) {
    throw new CliError({ code: "INVALID_JSON_RESPONSE", message: "Agent API inboxAppFollow returned an empty response body" });
  }
  writeText(ctx.io, formatAppTopicFollowed(res.data), NL);
}

/** `raft inbox mute|unmute`. */
export async function runAppMute(
  ctx: CommandContext,
  opts: { target?: string; category?: string },
  muted: boolean,
): Promise<void> {
  const target = opts.target?.trim() ?? "";
  const verb = muted ? "mute" : "unmute";
  if (!target) {
    throw new CliError({
      message: `Give the App to ${verb} with --target "app:<app>".`,
      suggestedNextAction: LIST_ITEMS,
    });
  }
  if (!isAppTarget(target)) {
    // A channel (`#name`, no thread or task suffix) has its own mute.
    const channel = target.startsWith("#") && !target.includes(":");
    throw new CliError({
      message: `raft inbox ${verb} takes an App target, app:<app>, as raft inbox check lists it.`,
      suggestedNextAction: channel
        ? `A channel is ${muted ? "muted" : "unmuted"} with: raft channel ${verb} --target ${JSON.stringify(target)}`
        : LIST_ITEMS,
    });
  }
  if (opts.category !== undefined && !opts.category.trim()) {
    throw new CliError({
      message: "--category is empty: give one of the App's categories, or leave --category out for the whole App.",
      suggestedNextAction: `raft inbox ${verb} --target ${JSON.stringify(target)}`,
    });
  }
  const category = opts.category?.trim() || null;
  const agentContext = ctx.loadAgentContext();
  const agentApi = createAgentApiSurfaceClient(ctx.createApiClient(agentContext));
  const request = category === null ? { target, muted } : { target, category, muted };
  const res = await agentApi.inbox.appMute(request);
  if (!res.ok) throw appChoiceFailure(res);
  if (!res.data) {
    throw new CliError({ code: "INVALID_JSON_RESPONSE", message: "Agent API inboxAppMute returned an empty response body" });
  }
  writeText(ctx.io, formatAppMuted(res.data), NL);
}
