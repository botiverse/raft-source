/**
 * #proj-notification:#8: one-time owner DM when an agent's configured model
 * drops out of its Computer's closed runtime model catalog (`model_unavailable`).
 *
 * Rules (Warden, #proj-notification:0380acba):
 * - Recipient: ONLY the agent's owner (`readinessAgentOwnerUserId`), never
 *   server admins and never a different Computer owner.
 * - Timing: once on the first flip of `(agentId, model)` to `model_unavailable`,
 *   whether `advisory` (live warm session) or `blocked` (cold). No second DM
 *   when `advisory` later turns `blocked`.
 * - Dedup & cap: keyed by `agentId` (not `machineId`), stored in Redis with an
 *   in-process fallback so it survives new readiness reports AND the agent
 *   moving to another Computer. Same 24-hour cap as `verification_required`.
 *   Never re-notifies for the same `(agentId, model)` until the model returns
 *   to the catalog and drops again (and at least 24 h have elapsed).
 * - Delivery: DM between the agent and its owner only (`targetAgentIds: []` so
 *   the agent is never woken; nothing posted in channels).
 */
import {
  isModelOfferedInClosedCatalog,
  runtimeHasClosedModelCatalog,
  type AgentActivity,
  type MachineRuntimeModelCatalog,
  type RuntimeConfigHydrationInput,
} from "@botiverse/raft-shared";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import { getRedis, isRedisAvailable } from "../redis";
import {
  agentModelUnavailableFact,
  isLiveSessionActivity,
  loadAgentModelSetAt,
  readinessAgentOwnerUserId,
} from "./runtimeReadinessService";

/** Same 24-hour re-notify cap as `verification_required` (READINESS_RENOTIFY_AFTER_MS). */
export const MODEL_UNAVAILABLE_RENOTIFY_AFTER_MS = 24 * 60 * 60_000;

const STATE_KEY_PREFIX = "slock:agent-model-unavailable-notice:v1";

export interface ModelUnavailableNoticeState {
  model: string;
  active: boolean;
  notifiedAtMs: number | null;
}

export type ModelUnavailableClaimResult =
  | { claimed: true; previous: ModelUnavailableNoticeState | null }
  | { claimed: false };

function stateKey(agentId: string): string {
  return `${STATE_KEY_PREFIX}:${agentId}`;
}

function parseState(raw: string | null | undefined): ModelUnavailableNoticeState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.model !== "string" || typeof parsed.active !== "boolean") return null;
    const notifiedAtMs = typeof parsed.notifiedAtMs === "number" && Number.isFinite(parsed.notifiedAtMs)
      ? parsed.notifiedAtMs
      : null;
    return { model: parsed.model, active: parsed.active, notifiedAtMs };
  } catch {
    return null;
  }
}

function evaluateClaim(
  prev: ModelUnavailableNoticeState | null,
  model: string,
  nowMs: number,
  renotifyAfterMs: number,
): { action: "claim"; next: ModelUnavailableNoticeState } | { action: "keep_suppressed"; next: ModelUnavailableNoticeState | null } {
  if (prev && prev.model === model) {
    if (prev.active) {
      return { action: "keep_suppressed", next: null };
    }
    if (prev.notifiedAtMs !== null && nowMs - prev.notifiedAtMs < renotifyAfterMs) {
      return { action: "keep_suppressed", next: { model, active: true, notifiedAtMs: prev.notifiedAtMs } };
    }
  }
  return { action: "claim", next: { model, active: true, notifiedAtMs: nowMs } };
}

function evaluateAvailable(
  prev: ModelUnavailableNoticeState | null,
  model: string,
): ModelUnavailableNoticeState | null {
  if (!prev || !prev.active) return null;
  if (prev.model === model) {
    return { model, active: false, notifiedAtMs: prev.notifiedAtMs };
  }
  return { model, active: false, notifiedAtMs: null };
}

// Atomic Redis Lua scripts keep concurrent catalog reports across replicas from double-notifying.
const CLAIM_LUA = `
local raw = redis.call("GET", KEYS[1])
local model = ARGV[1]
local nowMs = tonumber(ARGV[2])
local capMs = tonumber(ARGV[3])
local prev = nil
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == "table" and type(decoded.model) == "string" and type(decoded.active) == "boolean" then
    prev = decoded
  end
end
if prev and prev.model == model then
  if prev.active then
    return { 0, "" }
  end
  if type(prev.notifiedAtMs) == "number" and (nowMs - prev.notifiedAtMs) < capMs then
    redis.call("SET", KEYS[1], cjson.encode({ model = model, active = true, notifiedAtMs = prev.notifiedAtMs }))
    return { 0, "" }
  end
end
redis.call("SET", KEYS[1], cjson.encode({ model = model, active = true, notifiedAtMs = nowMs }))
return { 1, raw or "" }
`;

const RECORD_AVAILABLE_LUA = `
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local ok, prev = pcall(cjson.decode, raw)
if not ok or type(prev) ~= "table" or prev.active ~= true then return 0 end
local model = ARGV[1]
if prev.model == model then
  redis.call("SET", KEYS[1], cjson.encode({ model = model, active = false, notifiedAtMs = prev.notifiedAtMs }))
else
  redis.call("SET", KEYS[1], cjson.encode({ model = model, active = false, notifiedAtMs = cjson.null }))
end
return 1
`;

const RELEASE_CLAIM_LUA = `
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local ok, cur = pcall(cjson.decode, raw)
if not ok or type(cur) ~= "table" then return 0 end
if cur.model ~= ARGV[1] or tonumber(cur.notifiedAtMs) ~= tonumber(ARGV[2]) then return 0 end
if ARGV[3] == "" then
  redis.call("DEL", KEYS[1])
else
  redis.call("SET", KEYS[1], ARGV[3])
end
return 1
`;

export interface ModelUnavailableNoticeBackend {
  claim(agentId: string, model: string, nowMs: number, renotifyAfterMs: number): Promise<ModelUnavailableClaimResult>;
  recordAvailable(agentId: string, model: string): Promise<void>;
  releaseClaim(agentId: string, model: string, claimedAtMs: number, previous: ModelUnavailableNoticeState | null): Promise<void>;
}

const localStates = new Map<string, ModelUnavailableNoticeState>();

export function createInMemoryModelUnavailableNoticeBackend(): ModelUnavailableNoticeBackend {
  const states = new Map<string, ModelUnavailableNoticeState>();
  return {
    async claim(agentId, model, nowMs, renotifyAfterMs) {
      const prev = states.get(agentId) ?? null;
      const decision = evaluateClaim(prev, model, nowMs, renotifyAfterMs);
      if (decision.action === "keep_suppressed") {
        if (decision.next) states.set(agentId, decision.next);
        return { claimed: false };
      }
      states.set(agentId, decision.next);
      return { claimed: true, previous: prev };
    },
    async recordAvailable(agentId, model) {
      const prev = states.get(agentId) ?? null;
      const next = evaluateAvailable(prev, model);
      if (next) states.set(agentId, next);
    },
    async releaseClaim(agentId, model, claimedAtMs, previous) {
      const cur = states.get(agentId);
      if (!cur || cur.model !== model || cur.notifiedAtMs !== claimedAtMs) return;
      if (previous) states.set(agentId, previous);
      else states.delete(agentId);
    },
  };
}

const sharedLocalBackend: ModelUnavailableNoticeBackend = {
  async claim(agentId, model, nowMs, renotifyAfterMs) {
    const prev = localStates.get(agentId) ?? null;
    const decision = evaluateClaim(prev, model, nowMs, renotifyAfterMs);
    if (decision.action === "keep_suppressed") {
      if (decision.next) localStates.set(agentId, decision.next);
      return { claimed: false };
    }
    localStates.set(agentId, decision.next);
    return { claimed: true, previous: prev };
  },
  async recordAvailable(agentId, model) {
    const prev = localStates.get(agentId) ?? null;
    const next = evaluateAvailable(prev, model);
    if (next) localStates.set(agentId, next);
  },
  async releaseClaim(agentId, model, claimedAtMs, previous) {
    const cur = localStates.get(agentId);
    if (!cur || cur.model !== model || cur.notifiedAtMs !== claimedAtMs) return;
    if (previous) localStates.set(agentId, previous);
    else localStates.delete(agentId);
  },
};

const redisBackend: ModelUnavailableNoticeBackend = {
  async claim(agentId, model, nowMs, renotifyAfterMs) {
    const result = await getRedis().eval(
      CLAIM_LUA,
      1,
      stateKey(agentId),
      model,
      String(nowMs),
      String(renotifyAfterMs),
    ) as [number, string];
    if (Number(result[0]) !== 1) return { claimed: false };
    return { claimed: true, previous: parseState(result[1]) };
  },
  async recordAvailable(agentId, model) {
    await getRedis().eval(RECORD_AVAILABLE_LUA, 1, stateKey(agentId), model);
  },
  async releaseClaim(agentId, model, claimedAtMs, previous) {
    await getRedis().eval(
      RELEASE_CLAIM_LUA,
      1,
      stateKey(agentId),
      model,
      String(claimedAtMs),
      previous ? JSON.stringify(previous) : "",
    );
  },
};

export class ModelUnavailableOwnerNoticeStore {
  constructor(
    private readonly backend: ModelUnavailableNoticeBackend = {
      claim: (...args) => (isRedisAvailable() ? redisBackend : sharedLocalBackend).claim(...args),
      recordAvailable: (...args) => (isRedisAvailable() ? redisBackend : sharedLocalBackend).recordAvailable(...args),
      releaseClaim: (...args) => (isRedisAvailable() ? redisBackend : sharedLocalBackend).releaseClaim(...args),
    },
    private readonly renotifyAfterMs: number = MODEL_UNAVAILABLE_RENOTIFY_AFTER_MS,
  ) {}

  claim(agentId: string, model: string, nowMs: number): Promise<ModelUnavailableClaimResult> {
    return this.backend.claim(agentId, model, nowMs, this.renotifyAfterMs);
  }

  recordAvailable(agentId: string, model: string): Promise<void> {
    return this.backend.recordAvailable(agentId, model);
  }

  releaseClaim(agentId: string, model: string, claimedAtMs: number, previous: ModelUnavailableNoticeState | null): Promise<void> {
    return this.backend.releaseClaim(agentId, model, claimedAtMs, previous);
  }
}

export const modelUnavailableOwnerNoticeStore = new ModelUnavailableOwnerNoticeStore();

export function __clearModelUnavailableOwnerNoticeLocalStateForTests(): void {
  localStates.clear();
}

export type ModelUnavailableNoticeCandidateAgent = RuntimeConfigHydrationInput & {
  id: string;
  serverId: string;
  runtime: string;
  createdAt: Date;
  creatorType?: string | null;
  creatorId?: string | null;
  assistantOwnerUserId?: string | null;
};

export interface ModelUnavailableCatalogNotifyInput {
  runtime: string;
  computerName: string;
  catalog: MachineRuntimeModelCatalog;
  agents: readonly ModelUnavailableNoticeCandidateAgent[];
  nowMs: number;
  store?: ModelUnavailableOwnerNoticeStore;
  loadModelSetAt?: (agentIds: readonly string[]) => Promise<Map<string, Date>>;
  getActivity: (agentId: string) => Promise<{ activity: AgentActivity } | null>;
  postOwnerNotice: (input: {
    agentId: string;
    ownerUserId: string;
    runtime: string;
    model: string;
    computerName: string;
    advisory: boolean;
  }) => Promise<boolean>;
}

/**
 * Evaluate agents on a Computer right after a closed-catalog runtime updates
 * its reported model list, sending at most one DM to each affected agent's
 * owner on the first flip to `model_unavailable` (advisory or blocked).
 */
export async function notifyModelUnavailableAfterCatalogUpdate(
  input: ModelUnavailableCatalogNotifyInput,
): Promise<{ notifiedAgentIds: string[] }> {
  const runtime = input.runtime.trim();
  if (!runtimeHasClosedModelCatalog(runtime)) return { notifiedAgentIds: [] };
  const slice = input.catalog.runtimes[runtime];
  if (!slice || slice.models.length === 0) return { notifiedAgentIds: [] };

  const candidates = input.agents.filter((agent) => {
    if (agent.runtime !== runtime) return false;
    const model = typeof agent.model === "string" ? agent.model.trim() : "";
    return Boolean(model && model !== "default" && model !== "auto");
  });
  if (candidates.length === 0) return { notifiedAgentIds: [] };

  const store = input.store ?? modelUnavailableOwnerNoticeStore;
  const loadModelSetAt = input.loadModelSetAt ?? ((ids) => loadAgentModelSetAt(ids));
  const modelSetAtByAgent = await loadModelSetAt(candidates.map((a) => a.id)).catch(() => null);
  const offeredIds = slice.models.map((entry) => entry.id);
  const notifiedAgentIds: string[] = [];

  await mapWithConcurrency(candidates, 8, async (agent) => {
    const model = agent.model!.trim();
    if (isModelOfferedInClosedCatalog(model, offeredIds)) {
      await store.recordAvailable(agent.id, model).catch(() => {});
      return;
    }

    // Fail safe if modelSetAt could not be loaded: stale-catalog guard treats null as unknown.
    const modelSetAt = modelSetAtByAgent ? (modelSetAtByAgent.get(agent.id) ?? agent.createdAt) : null;
    const resolvedActivity = await input.getActivity(agent.id).catch(() => null);
    const hasLiveSession = isLiveSessionActivity(resolvedActivity?.activity);
    const fact = agentModelUnavailableFact(
      { ...agent, modelSetAt },
      { online: true, modelCatalog: input.catalog },
      { hasLiveSession },
    );
    if (!fact) return;

    // Warden (#proj-notification:0380acba): ONLY the agent's owner, never server admins or a different Computer owner.
    const ownerUserId = readinessAgentOwnerUserId(agent);
    if (!ownerUserId) return;

    const claim = await store.claim(agent.id, model, input.nowMs);
    if (!claim.claimed) return;

    const posted = await input.postOwnerNotice({
      agentId: agent.id,
      ownerUserId,
      runtime,
      model,
      computerName: input.computerName,
      advisory: fact.behaviour === "advisory",
    }).catch(() => false);

    if (posted) {
      notifiedAgentIds.push(agent.id);
    } else {
      await store.releaseClaim(agent.id, model, input.nowMs, claim.previous).catch(() => {});
    }
  });

  return { notifiedAgentIds };
}
