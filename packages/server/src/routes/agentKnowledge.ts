import type { Request, Response } from "express";
import {
  currentTimeMs,
  hasManualContextCapability,
  MANUAL_CONTEXT_CAPABILITY,
  RAFT_CLIENT_CAPABILITIES_HEADER,
  RAFT_CLIENT_VERSION_HEADER,
  RAFT_COMPUTER_VERSION_HEADER,
  RAFT_DAEMON_VERSION_HEADER,
  RAFT_RUNTIME_HEADER,
  type KnowledgeContextField,
} from "@botiverse/raft-shared";
import {
  agentBelongsToServer,
  agentKnowledgeAudienceForAgent,
  buildAgentKnowledgeIndexCommand,
  buildAgentKnowledgeNotFoundGuidanceWithCandidates,
  normalizeKnowledgeSearchScope,
  normalizeKnowledgeTopic,
  normalizeOptionalKnowledgeField,
  recordAgentKnowledgeEvent,
  resolveAgentKnowledgeDocWithDiscovery,
  manualQueryNeedsEnglish,
  searchAgentKnowledgeDocsWithResolution,
  validateKnowledgeIntent,
  validateKnowledgeReason,
  type AgentKnowledgeDoc,
  type AgentKnowledgeSearchResult,
  type AgentKnowledgeSource,
} from "../services/agentKnowledgeService";
import { refuse, type RefusalInput } from "../lib/refusal";
import { SERVER_VERSION } from "../version";
import { getLatestComputerVersion } from "../services/computerVersionService";
import { COMPUTER_UPGRADE_HINT_VARIANT, manualComputerUpgradeHint } from "../services/agentKnowledgeUpgradeHint";

const KNOWLEDGE_SOURCE_INVALID_REFUSAL: RefusalInput = {
  code: "knowledge_source_invalid",
  error: "Knowledge requests must come from an implemented source",
};

const KNOWLEDGE_AGENT_MISSING_REFUSAL: RefusalInput = {
  code: "knowledge_agent_missing",
  error: "Agent no longer exists",
};

export interface AgentKnowledgeActor {
  agentId: string;
  serverId: string;
  computerId?: string | null;
}

export async function handleAgentKnowledgeGet(
  req: Request,
  res: Response,
  actor: AgentKnowledgeActor,
): Promise<void> {
  const startedAt = Date.now();
  const source = resolveKnowledgeSource(req);
  const requestEnvironment = resolveKnowledgeRequestEnvironment(req);
  if (!source) {
    refuse(res, 400, KNOWLEDGE_SOURCE_INVALID_REFUSAL);
    return;
  }

  const topic = normalizeKnowledgeTopic(req.query.topic);
  if (!topic) {
    refuse(res, 400, { code: "knowledge_topic_invalid", error: "topic query parameter is required" });
    return;
  }

  const contextContractVersion = resolveKnowledgeContextContractVersion(req);
  const contextRequired = knowledgeContextRequired(source, contextContractVersion);
  const intent = resolveKnowledgeContext(
    req.query.intent,
    "intent",
    contextRequired,
  );
  if (!intent.ok) {
    refuse(res, 400, { code: "knowledge_intent_invalid", error: intent.error ?? "intent is invalid" });
    return;
  }

  const reason = resolveKnowledgeContext(
    req.query.reason,
    "reason",
    contextRequired,
  );
  if (!reason.ok) {
    refuse(res, 400, { code: "knowledge_reason_invalid", error: reason.error ?? "reason is invalid" });
    return;
  }

  const turnId = resolveCorrelationField(req.query.turn_id, req.header("X-Slock-Turn-Id"));
  if (!turnId.ok) {
    refuse(res, 400, { code: "knowledge_turn_id_invalid", error: turnId.error });
    return;
  }

  const traceId = resolveCorrelationField(req.query.trace_id, req.header("X-Slock-Trace-Id"));
  if (!traceId.ok) {
    refuse(res, 400, { code: "knowledge_trace_id_invalid", error: traceId.error });
    return;
  }

  try {
    const belongs = await agentBelongsToServer(actor.agentId, actor.serverId);
    if (!belongs) {
      refuse(res, 401, KNOWLEDGE_AGENT_MISSING_REFUSAL);
      return;
    }

    // One audience per request: App-gated pages are visible only where their App is installed.
    const audience = agentKnowledgeAudienceForAgent(actor.serverId, actor.agentId);
    const resolved = await resolveAgentKnowledgeDocWithDiscovery(topic, audience);
    if (!resolved) {
      const guidance = await buildAgentKnowledgeNotFoundGuidanceWithCandidates(
        topic,
        contextRequired,
        audience,
      );
      await recordAgentKnowledgeEvent({
        serverId: actor.serverId,
        agentId: actor.agentId,
        computerId: actor.computerId ?? null,
        topicOrPath: topic,
        source,
        ...requestEnvironment,
        status: "not_found",
        operation: "get",
        latencyMs: Date.now() - startedAt,
        turnId: turnId.value,
        traceId: traceId.value,
        intent: intent.value,
        reason: reason.value,
        contextContractVersion,
      });
      // The step carries the candidates, the suggested ids and the commands.
      refuse(res, 404, {
        code: "knowledge_not_found",
        error: "Manual topic not found.",
        suggestedNextAction: guidance.suggestedNextAction,
      });
      return;
    }

    // Only a caller on a Computer can get the line, so only then look up the latest release.
    const computerVersion = reportedEnvironmentValue(req.header(RAFT_COMPUTER_VERSION_HEADER));
    const hint = computerVersion ? manualComputerUpgradeHint(computerVersion, await getLatestComputerVersion()) : null;
    // docVersion stays the page's own: the hint is a line about the caller, not the page.
    const doc = hint ? { ...resolved.doc, content: `${hint}\n\n${resolved.doc.content}` } : resolved.doc;
    const responseBytes = Buffer.byteLength(doc.content, "utf8");
    await recordAgentKnowledgeEvent({
      serverId: actor.serverId,
      agentId: actor.agentId,
      computerId: actor.computerId ?? null,
      docId: doc.docId,
      topicOrPath: topic,
      docVersion: doc.docVersion,
      docState: doc.docState,
      source,
      ...requestEnvironment,
      status: "success",
      operation: "get",
      servedVariant: hint ? COMPUTER_UPGRADE_HINT_VARIANT : null,
      resolution: resolved.resolution,
      latencyMs: Date.now() - startedAt,
      responseBytes,
      turnId: turnId.value,
      traceId: traceId.value,
      intent: intent.value,
      reason: reason.value,
      contextContractVersion,
    });

    res.status(200).json(serializeKnowledgeDoc(doc));
  } catch (err) {
    console.error("agent.knowledge.get error:", err);
    try {
      await recordAgentKnowledgeEvent({
        serverId: actor.serverId,
        agentId: actor.agentId,
        computerId: actor.computerId ?? null,
        topicOrPath: topic,
        source,
        ...requestEnvironment,
        status: "error",
        operation: "get",
        latencyMs: Date.now() - startedAt,
        turnId: turnId.value,
        traceId: traceId.value,
        intent: intent.value,
        reason: reason.value,
        contextContractVersion,
      });
    } catch (eventErr) {
      console.error("agent.knowledge.get event write failed:", eventErr);
    }
    res.status(500).json({
      ok: false,
      code: "knowledge_internal_error",
      error: "Failed to load manual topic",
    });
  }
}

export async function handleAgentKnowledgeSearch(
  req: Request,
  res: Response,
  actor: AgentKnowledgeActor,
): Promise<void> {
  const startedAt = Date.now();
  const source = resolveKnowledgeSource(req);
  const requestEnvironment = resolveKnowledgeRequestEnvironment(req);
  if (!source) {
    refuse(res, 400, KNOWLEDGE_SOURCE_INVALID_REFUSAL);
    return;
  }

  const query = normalizeKnowledgeTopic(req.query.query);
  if (!query) {
    refuse(res, 400, { code: "knowledge_query_invalid", error: "query parameter is required" });
    return;
  }

  const scope = normalizeKnowledgeSearchScope(req.query.scope);
  if (scope === undefined) {
    refuse(res, 400, { code: "knowledge_scope_invalid", error: "scope must be omitted or set to recipes" });
    return;
  }

  const contextContractVersion = resolveKnowledgeContextContractVersion(req);
  const contextRequired = knowledgeContextRequired(source, contextContractVersion);
  const intent = resolveKnowledgeContext(
    req.query.intent,
    "intent",
    contextRequired,
  );
  if (!intent.ok) {
    refuse(res, 400, { code: "knowledge_intent_invalid", error: intent.error ?? "intent is invalid" });
    return;
  }

  const reason = resolveKnowledgeContext(
    req.query.reason,
    "reason",
    contextRequired,
  );
  if (!reason.ok) {
    refuse(res, 400, { code: "knowledge_reason_invalid", error: reason.error ?? "reason is invalid" });
    return;
  }

  const turnId = resolveCorrelationField(req.query.turn_id, req.header("X-Slock-Turn-Id"));
  if (!turnId.ok) {
    refuse(res, 400, { code: "knowledge_turn_id_invalid", error: turnId.error });
    return;
  }

  const traceId = resolveCorrelationField(req.query.trace_id, req.header("X-Slock-Trace-Id"));
  if (!traceId.ok) {
    refuse(res, 400, { code: "knowledge_trace_id_invalid", error: traceId.error });
    return;
  }

  try {
    const belongs = await agentBelongsToServer(actor.agentId, actor.serverId);
    if (!belongs) {
      refuse(res, 401, KNOWLEDGE_AGENT_MISSING_REFUSAL);
      return;
    }

    if (manualQueryNeedsEnglish(query)) {
      await recordAgentKnowledgeEvent({
        serverId: actor.serverId,
        agentId: actor.agentId,
        computerId: actor.computerId ?? null,
        topicOrPath: query,
        source,
        ...requestEnvironment,
        status: "not_found",
        operation: "search",
        // This is a deliberate language-policy rejection, not an ordinary
        // retrieval miss; keep status stable while preserving the distinction.
        resolution: "language_gate",
        // Injected clock seam keeps latency deterministic in tests.
        latencyMs: currentTimeMs() - startedAt,
        turnId: turnId.value,
        traceId: traceId.value,
        intent: intent.value,
        reason: reason.value,
        contextContractVersion,
      });
      const retryContext = contextRequired ? ", keeping your --intent/--reason" : "";
      refuse(res, 404, {
        code: "knowledge_language_unsupported",
        error: "The Manual is written in English and is not translated. Search in English.",
        suggestedNextAction: `Retry the same question using English keywords${retryContext}. To browse all topics, run:\n${buildAgentKnowledgeIndexCommand(contextRequired)}`,
      });
      return;
    }

    const searchOutcome = await searchAgentKnowledgeDocsWithResolution(
      query,
      scope,
      agentKnowledgeAudienceForAgent(actor.serverId, actor.agentId),
    );
    const { results } = searchOutcome;
    const responseBytes = Buffer.byteLength(JSON.stringify({ query, scope, results }), "utf8");
    if (results.length === 0) {
      await recordAgentKnowledgeEvent({
        serverId: actor.serverId,
        agentId: actor.agentId,
        computerId: actor.computerId ?? null,
        topicOrPath: query,
        source,
        ...requestEnvironment,
        status: "not_found",
        operation: "search",
        latencyMs: Date.now() - startedAt,
        turnId: turnId.value,
        traceId: traceId.value,
        intent: intent.value,
        reason: reason.value,
        contextContractVersion,
      });
      const scopeHint = scope ? ` in ${scope}` : "";
      const indexCommand = buildAgentKnowledgeIndexCommand(contextRequired);
      const retryContext = contextRequired ? ", keeping your --intent/--reason" : "";
      // The sentence names no flag; the step keeps the --intent/--reason wording.
      const sentenceContext = contextRequired ? ", keeping your intent and reason" : "";
      refuse(res, 404, {
        code: "knowledge_not_found",
        error: `Manual search found no matching topics${scopeHint}. Retry with different keywords${sentenceContext}.`,
        suggestedNextAction: `Retry with different keywords${retryContext}. To browse all topics, run:\n${indexCommand}`,
      });
      return;
    }

    await recordAgentKnowledgeEvent({
      serverId: actor.serverId,
      agentId: actor.agentId,
      computerId: actor.computerId ?? null,
      docId: results[0]?.slug ?? null,
      topicOrPath: query,
      docVersion: results[0]?.docVersion ?? null,
      docState: results[0]?.docState ?? null,
      source,
      ...requestEnvironment,
      status: "success",
      operation: "search",
      resolution: searchOutcome.resolution,
      latencyMs: Date.now() - startedAt,
      responseBytes,
      turnId: turnId.value,
      traceId: traceId.value,
      intent: intent.value,
      reason: reason.value,
      contextContractVersion,
    });

    res.status(200).json(serializeKnowledgeSearch(query, scope, results));
  } catch (err) {
    console.error("agent.knowledge.search error:", err);
    try {
      await recordAgentKnowledgeEvent({
        serverId: actor.serverId,
        agentId: actor.agentId,
        computerId: actor.computerId ?? null,
        topicOrPath: query,
        source,
        ...requestEnvironment,
        status: "error",
        operation: "search",
        latencyMs: Date.now() - startedAt,
        turnId: turnId.value,
        traceId: traceId.value,
        intent: intent.value,
        reason: reason.value,
        contextContractVersion,
      });
    } catch (eventErr) {
      console.error("agent.knowledge.search event write failed:", eventErr);
    }
    res.status(500).json({
      ok: false,
      code: "knowledge_internal_error",
      error: "Failed to search manual topics",
    });
  }
}

function serializeKnowledgeDoc(doc: AgentKnowledgeDoc) {
  return {
    ok: true,
    docId: doc.docId,
    topicOrPath: doc.topicOrPath,
    docVersion: doc.docVersion,
    docState: doc.docState,
    contentType: doc.contentType,
    content: doc.content,
  };
}

/**
 * Exported for the delivery-surface test: the agent-facing payload shape is a
 * contract, and asserting it only at the service boundary once let the match
 * reasons be computed and then silently dropped here.
 */
export function serializeKnowledgeSearch(query: string, scope: string | null, results: AgentKnowledgeSearchResult[]) {
  return {
    ok: true,
    query,
    scope,
    // Match reasons are part of the agent-facing contract, not internal
    // scoring detail: an agent decides whether to open a result from these.
    // Additive fields — older carriers ignore what they do not model.
    results: results.map(({ slug, title, firstScreen, matchedTerms, correctedTerms }) => ({
      slug,
      title,
      firstScreen,
      matchedTerms,
      correctedTerms,
    })),
  };
}

/**
 * `cli`: the raft CLI (also anything forwarded by a Computer's agent proxy,
 * which stamps `cli` on every request). `sdk`: the raft SDK, which names
 * itself, and a request with no client header at all: SDK builds before it
 * named itself, and the cloud runtime, send none. Any other value is refused.
 */
function resolveKnowledgeSource(req: Request): AgentKnowledgeSource | null {
  // Dual-read is permanent: senders switched from X-Slock-Client to
  // X-Raft-Client in the slock→raft rename, but already-deployed CLI/daemon
  // builds keep sending the legacy header indefinitely.
  const client = req.header("X-Raft-Client") ?? req.header("X-Slock-Client");
  if (client === undefined || client === "sdk") return "sdk";
  return client === "cli" ? "cli" : null;
}

const MAX_REPORTED_ENVIRONMENT_LENGTH = 64;

/**
 * What the caller reported about itself, and which server build served the
 * page, so a Manual read can be told apart by environment when mining where
 * agents get stuck. Versions and runtime are self-reported headers (the CLI
 * sends its version; a Computer's agent proxy adds daemon version and
 * runtime), stored as given and cut to a short length; they carry no
 * authority. Every row written here was served by the server.
 */
function resolveKnowledgeRequestEnvironment(req: Request) {
  return {
    clientVersion: reportedEnvironmentValue(req.header(RAFT_CLIENT_VERSION_HEADER)),
    daemonVersion: reportedEnvironmentValue(req.header(RAFT_DAEMON_VERSION_HEADER)),
    runtime: reportedEnvironmentValue(req.header(RAFT_RUNTIME_HEADER)),
    contentVersion: SERVER_VERSION,
    servedFrom: "server" as const,
  };
}

function reportedEnvironmentValue(raw: string | undefined): string | null {
  const value = raw?.trim();
  return value ? value.slice(0, MAX_REPORTED_ENVIRONMENT_LENGTH) : null;
}

/**
 * Whether intent and reason are required: when the client declares the
 * Manual context contract, and always for the SDK source, declared or
 * inferred (the SDK's manual operations refuse a call without both).
 */
function knowledgeContextRequired(source: AgentKnowledgeSource, contextContractVersion: string | null): boolean {
  return contextContractVersion !== null || source === "sdk";
}

function resolveKnowledgeContextContractVersion(req: Request): string | null {
  return hasManualContextCapability(req.header(RAFT_CLIENT_CAPABILITIES_HEADER))
    ? MANUAL_CONTEXT_CAPABILITY
    : null;
}

function resolveKnowledgeContext(
  raw: unknown,
  field: KnowledgeContextField,
  required: boolean,
): { ok: true; value: string | null } | { ok: false; value: null; error: string } {
  const missing = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
  if (!required && missing) return { ok: true, value: null };
  return field === "intent" ? validateKnowledgeIntent(raw) : validateKnowledgeReason(raw);
}

function resolveCorrelationField(
  queryValue: unknown,
  headerValue: string | undefined,
): { ok: true; value: string | null } | { ok: false; error: string } {
  const fromQuery = normalizeOptionalKnowledgeField(queryValue);
  const fromHeader = normalizeOptionalKnowledgeField(headerValue);
  if (fromQuery && fromHeader && fromQuery !== fromHeader) {
    return { ok: false, error: "query parameter and header value disagree" };
  }
  return { ok: true, value: fromHeader ?? fromQuery };
}
