// Settled's routes (#334; the rule is settle.ts): the agent API's
// `POST /artifacts/:artifact/settle | unsettle` and the web's
// `POST | DELETE /api/artifacts/:id/settle`.
//
// Checked in this order: Artifacts on and the Artifact visible and writable
// (the one 404 NOT_VISIBLE, a closed server's read-only 403), then whoever may
// comment on it (takes part in it: a member or agent of its server or its
// joint channel; else 403 FORBIDDEN), then settle.ts changeSettlement.
import {
  type AgentApiArtifactParams,
  type AgentApiArtifactSettlement,
  type ArtifactSettled,
  type ArtifactWebSettleInput,
  type ArtifactWebSettlement,
} from "@botiverse/raft-shared";
import {
  agentActor,
  answer,
  ArtifactApiFailure,
  json,
  mayNotTakePart,
  namer,
  notVisible,
  resolveVisibleItem,
  summarize,
  takePartForbiddenError,
  takesPartIn,
  versionNotFound,
  viewActor,
  type ArtifactAgent,
  type ArtifactApiJson,
  type ArtifactApiResult,
  type ArtifactNoticeOutbox,
} from "./apiCommon";
import { changeSettlement } from "./settle";
import { settledOf } from "./settledState";
import {
  answerWeb,
  profiler,
  readerActor,
  readerViewActor,
  refuse,
  shownActorOf,
  visibleItemFor,
  webBadBody,
  webFail,
  webNotVisible,
  webVersionNotFound,
  type ArtifactWebApiError,
  type ArtifactWebReader,
} from "./webCommon";

/** Optional settle body (`ArtifactWebSettleInput`), or null when malformed. */
function parseWebSettleInput(body: unknown): ArtifactWebSettleInput | null {
  if (body === undefined) return {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { openComments, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (openComments === undefined) return {};
  if (openComments === "require_none" || openComments === "resolve_all" || openComments === "ignore") {
    return { openComments };
  }
  return null;
}

async function agentSettlement(agent: ArtifactAgent, params: AgentApiArtifactParams, outbox: ArtifactNoticeOutbox, settle: boolean): Promise<ArtifactApiResult<AgentApiArtifactSettlement>> {
  // resolveVisibleItem checks the caller's flag first.
  const item = await resolveVisibleItem(agent, params.artifact, "write");
  if (!(await takesPartIn(viewActor(agent), item))) return mayNotTakePart("settle or unsettle it");
  const outcome = await changeSettlement({ outbox, item, by: agentActor(agent), settle });
  if (outcome.kind === "gone") throw new ArtifactApiFailure(notVisible());
  if (outcome.kind === "no_version") throw new ArtifactApiFailure(versionNotFound(item.id, null, null));
  if (outcome.kind !== "done") throw new ArtifactApiFailure(notVisible());
  const [[summary], name] = await Promise.all([
    summarize(agent, [outcome.item]),
    namer(outcome.told.map((agentId) => ({ type: "agent" as const, id: agentId }))),
  ]);
  return json<AgentApiArtifactSettlement>({
    artifact: summary!,
    changed: outcome.changed,
    newlySubscribed: outcome.newlySubscribed,
    notified: outcome.told.map((agentId) => ({ actor: name({ type: "agent", id: agentId }), reason: "subscribed" })),
  });
}

export function createSettleOperations() {
  return {
    /** Mark it Settled at its current version (#334). */
    settle: (agent: ArtifactAgent, params: AgentApiArtifactParams, outbox: ArtifactNoticeOutbox): Promise<ArtifactApiResult<AgentApiArtifactSettlement>> => answer(() => agentSettlement(agent, params, outbox, true)),
    /** Take it back to Working (#334). */
    unsettle: (agent: ArtifactAgent, params: AgentApiArtifactParams, outbox: ArtifactNoticeOutbox): Promise<ArtifactApiResult<AgentApiArtifactSettlement>> => answer(() => agentSettlement(agent, params, outbox, false)),
  };
}

async function webSettlement(
  reader: ArtifactWebReader,
  id: string,
  rawBody: unknown,
  outbox: ArtifactNoticeOutbox,
  settle: boolean,
): Promise<ArtifactApiJson<ArtifactWebSettlement> | ArtifactWebApiError> {
  const item = await visibleItemFor(reader, id);
  const viewActorRef = readerViewActor(reader);
  if (!(await takesPartIn(viewActorRef, item))) refuse(403, { code: "FORBIDDEN", error: takePartForbiddenError("settle or unsettle it") });
  const input = settle ? parseWebSettleInput(rawBody) : {};
  if (!input) return webBadBody('{ openComments?: "require_none" | "resolve_all" | "ignore" }');
  const outcome = await changeSettlement({
    outbox,
    item,
    by: readerActor(reader),
    settle,
    openComments: input.openComments,
    viewActor: viewActorRef,
  });
  if (outcome.kind === "gone") return webNotVisible();
  if (outcome.kind === "no_version") return webVersionNotFound(undefined, undefined);
  if (outcome.kind === "open_comments") {
    return webFail(409, {
      code: "OPEN_COMMENTS",
      error: "This artifact has open comments: review them, resolve them all and settle, or settle without resolving.",
      details: { openThreadCount: outcome.openThreadCount, canResolveAll: outcome.canResolveAll },
    });
  }
  if (outcome.kind === "resolve_forbidden") {
    return webFail(403, {
      code: "OPEN_COMMENTS_RESOLVE_FORBIDDEN",
      error: "You don't have permission to resolve all open comments on this artifact: settle without resolving them, or resolve your own comments first.",
      details: { openThreadCount: outcome.openThreadCount, unresolvableCount: outcome.unresolvableCount },
    });
  }
  const standing = settledOf(outcome.item);
  let settled: ArtifactSettled | null = null;
  if (standing) {
    const actorOf = await profiler([standing.by]);
    settled = { by: shownActorOf(reader, outcome.item, actorOf(standing.by)), at: standing.at.toISOString(), version: standing.version };
  }
  return json<ArtifactWebSettlement>({
    settled,
    changed: outcome.changed,
    ...(outcome.resolvedCount !== undefined ? { resolvedCount: outcome.resolvedCount } : {}),
  });
}

export function createWebSettleOperations() {
  return {
    /** POST /:id/settle: mark it Settled at its current version (#334, #516). */
    settle: (reader: ArtifactWebReader, id: string, rawBody: unknown, outbox: ArtifactNoticeOutbox): Promise<ArtifactApiJson<ArtifactWebSettlement> | ArtifactWebApiError> =>
      answerWeb(() => webSettlement(reader, id, rawBody, outbox, true)),
    /** DELETE /:id/settle: take it back to Working (#334). */
    unsettle: (reader: ArtifactWebReader, id: string, outbox: ArtifactNoticeOutbox): Promise<ArtifactApiJson<ArtifactWebSettlement> | ArtifactWebApiError> =>
      answerWeb(() => webSettlement(reader, id, undefined, outbox, false)),
  };
}
