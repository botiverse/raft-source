import assert from "node:assert/strict";
import { test } from "vitest";
import type { MachineRuntimeModelCatalog } from "@botiverse/raft-shared";
import {
  createInMemoryModelUnavailableNoticeBackend,
  MODEL_UNAVAILABLE_RENOTIFY_AFTER_MS,
  ModelUnavailableOwnerNoticeStore,
  notifyModelUnavailableAfterCatalogUpdate,
  type ModelUnavailableNoticeCandidateAgent,
} from "./modelUnavailableOwnerNotice";

const T0 = Date.parse("2026-11-26T10:00:00Z");
const T1 = Date.parse("2026-11-26T11:00:00Z");

function makeCatalog(models: string[], updatedAtMs: number): MachineRuntimeModelCatalog {
  return {
    runtimes: {
      antigravity: {
        models: models.map((id) => ({ id, label: id })),
        updatedAt: new Date(updatedAtMs).toISOString(),
      },
    },
  };
}

function makeAgent(overrides: Partial<ModelUnavailableNoticeCandidateAgent> = {}): ModelUnavailableNoticeCandidateAgent {
  return {
    id: "agent-muse",
    serverId: "server-1",
    runtime: "antigravity",
    model: "gemini-4-neon",
    runtimeConfig: null,
    reasoningEffort: null,
    envVars: null,
    createdAt: new Date(T0),
    creatorType: "user",
    creatorId: "user-agent-owner",
    assistantOwnerUserId: null,
    ...overrides,
  };
}

test("#proj-notification:#8: notifies agent owner once on advisory flip, never re-notifies on advisory->blocked or Computer move, and respects return + 24h cap", async () => {
  const store = new ModelUnavailableOwnerNoticeStore(createInMemoryModelUnavailableNoticeBackend());
  const posted: Array<{ agentId: string; ownerUserId: string; model: string; computerName: string; advisory: boolean }> = [];
  const postOwnerNotice = async (notice: { agentId: string; ownerUserId: string; runtime: string; model: string; computerName: string; advisory: boolean }) => {
    posted.push({ agentId: notice.agentId, ownerUserId: notice.ownerUserId, model: notice.model, computerName: notice.computerName, advisory: notice.advisory });
    return true;
  };
  const agent = makeAgent();
  const loadModelSetAt = async () => new Map<string, Date>([[agent.id, new Date(T0)]]);

  // 1. First flip while live session is warm -> sends ONE advisory DM to agent's owner.
  const first = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac A",
    catalog: makeCatalog(["gemini-4-hydrogen"], T1),
    agents: [agent],
    nowMs: T1,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "online" }),
    postOwnerNotice,
  });
  assert.deepEqual(first.notifiedAgentIds, ["agent-muse"]);
  assert.deepEqual(posted, [
    { agentId: "agent-muse", ownerUserId: "user-agent-owner", model: "gemini-4-neon", computerName: "Mac A", advisory: true },
  ]);

  // 2. Session goes cold (advisory -> blocked) + another catalog report -> NO second DM.
  const afterCold = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac A",
    catalog: makeCatalog(["gemini-4-hydrogen"], T1 + 60_000),
    agents: [agent],
    nowMs: T1 + 60_000,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  assert.deepEqual(afterCold.notifiedAgentIds, []);
  assert.equal(posted.length, 1);

  // 3. Agent moves to another Computer (Mac B) whose catalog also lacks gemini-4-neon -> NO duplicate DM.
  const afterMove = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac B",
    catalog: makeCatalog(["gemini-4-hydrogen"], T1 + 120_000),
    agents: [agent],
    nowMs: T1 + 120_000,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  assert.deepEqual(afterMove.notifiedAgentIds, []);
  assert.equal(posted.length, 1);

  // 4. Even after >24 h, if the model NEVER returned, still NO second DM.
  const stillMissingAfter25h = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac B",
    catalog: makeCatalog(["gemini-4-hydrogen"], T1 + MODEL_UNAVAILABLE_RENOTIFY_AFTER_MS + 3_600_000),
    agents: [agent],
    nowMs: T1 + MODEL_UNAVAILABLE_RENOTIFY_AFTER_MS + 3_600_000,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  assert.deepEqual(stillMissingAfter25h.notifiedAgentIds, []);
  assert.equal(posted.length, 1);

  // 5. Model returns to catalog, then drops again WITHIN 24 h -> suppressed by 24 h cap.
  await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac B",
    catalog: makeCatalog(["gemini-4-neon", "gemini-4-hydrogen"], T1 + 3_600_000),
    agents: [agent],
    nowMs: T1 + 3_600_000,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  const flapWithin24h = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac B",
    catalog: makeCatalog(["gemini-4-hydrogen"], T1 + 7_200_000),
    agents: [agent],
    nowMs: T1 + 7_200_000,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  assert.deepEqual(flapWithin24h.notifiedAgentIds, []);
  assert.equal(posted.length, 1);

  // 6. Model returns again and drops AFTER 24 h -> sends ONE fresh blocked DM.
  const tAfter24h = T1 + MODEL_UNAVAILABLE_RENOTIFY_AFTER_MS + 60_000;
  await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac B",
    catalog: makeCatalog(["gemini-4-neon", "gemini-4-hydrogen"], tAfter24h),
    agents: [agent],
    nowMs: tAfter24h,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  const dropAfter24h = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac B",
    catalog: makeCatalog(["gemini-4-hydrogen"], tAfter24h + 1_000),
    agents: [agent],
    nowMs: tAfter24h + 1_000,
    store,
    loadModelSetAt,
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  assert.deepEqual(dropAfter24h.notifiedAgentIds, ["agent-muse"]);
  assert.equal(posted.length, 2);
  assert.equal(posted[1]?.advisory, false);
});

test("#proj-notification:#8: skips agents without a human owner, respects stale-catalog guard, and releases claim if DM posting fails", async () => {
  const store = new ModelUnavailableOwnerNoticeStore(createInMemoryModelUnavailableNoticeBackend());
  const systemCreated = makeAgent({ id: "agent-sys", creatorType: "system", creatorId: null, assistantOwnerUserId: null });
  const assistant = makeAgent({ id: "agent-asst", creatorType: "system", creatorId: null, assistantOwnerUserId: "user-asst-owner" });
  const staleAgent = makeAgent({ id: "agent-stale", createdAt: new Date(T1 + 10_000) });

  let failFirst = true;
  const attempts: Array<{ agentId: string; ownerUserId: string }> = [];
  const postOwnerNotice = async (notice: { agentId: string; ownerUserId: string }) => {
    attempts.push({ agentId: notice.agentId, ownerUserId: notice.ownerUserId });
    if (failFirst) {
      failFirst = false;
      return false;
    }
    return true;
  };

  const first = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac A",
    catalog: makeCatalog(["gemini-4-hydrogen"], T1),
    agents: [systemCreated, assistant, staleAgent],
    nowMs: T1,
    store,
    loadModelSetAt: async () => new Map(),
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  assert.deepEqual(first.notifiedAgentIds, []);
  // Only the assistant (which has an owner) was attempted; systemCreated and staleAgent were skipped.
  assert.deepEqual(attempts, [{ agentId: "agent-asst", ownerUserId: "user-asst-owner" }]);

  // Because the first DM post failed, the claim was released and the next report retries cleanly.
  const retry = await notifyModelUnavailableAfterCatalogUpdate({
    runtime: "antigravity",
    computerName: "Mac A",
    catalog: makeCatalog(["gemini-4-hydrogen"], T1 + 5_000),
    agents: [systemCreated, assistant, staleAgent],
    nowMs: T1 + 5_000,
    store,
    loadModelSetAt: async () => new Map(),
    getActivity: async () => ({ activity: "offline" }),
    postOwnerNotice,
  });
  assert.deepEqual(retry.notifiedAgentIds, ["agent-asst"]);
  assert.equal(attempts.length, 2);
});
