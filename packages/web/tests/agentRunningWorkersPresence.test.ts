import assert from "node:assert/strict";

import { createIntl } from "react-intl";

import { applyAgentActivityState } from "../src/store/agentActivityStateEvent";
import { resolveAgentDisplayState, useAgentStore } from "../src/store/agentStore";
import { activityPresence, formatAgentDisplayStateText, isBusyThroughWorkers, membersStatusWordActivity } from "../src/utils/activity";
import { selectWorkingAgentCount } from "../src/features/members/membersWorkingCount";
import { useServerStore } from "../src/store/serverStore";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

/**
 * An agent whose Worker is working shows as busy (Tenny, Sage): online with
 * `runningWorkers` > 0 is the busy light and "Working through a Worker";
 * its own thinking/working, an error, offline and a delivery hold come first;
 * another server's agent (joint channel), or any agent to a Guest, reads
 * "Working through Workers".
 */

const enIntl = createIntl({ locale: "en", messages: en });
const zhIntl = createIntl({ locale: "zh-CN", messages: zhCn });
const member = { id: "s1", role: "member" as const };
const guest = { id: "s1", role: "guest" as const };
const online = (runningWorkers?: number, extra: Record<string, unknown> = {}) => ({ activity: "online" as const, activityDetail: "", detailKind: "idle" as const, ...(runningWorkers ? { runningWorkers } : {}), ...extra });

test("activityPresence: online with running Workers is busy; error and offline never are", () => {
  assert.equal(activityPresence("online"), "online");
  assert.equal(activityPresence("online", 0), "online");
  assert.equal(activityPresence("online", 1), "busy");
  assert.equal(activityPresence("error", 2), "error");
  assert.equal(activityPresence("offline", 2), "offline");
  assert.equal(activityPresence("working", 2), "busy");
});

test("the label: 1 Worker, N Workers, in English and Simplified Chinese", () => {
  const one = resolveAgentDisplayState({ status: "active" }, online(1), false, undefined, false, member);
  assert.equal(one.runningWorkers, 1);
  assert.equal(activityPresence(one.activity, one.runningWorkers), "busy");
  assert.equal(formatAgentDisplayStateText(enIntl, one), "Working through a Worker");
  assert.equal(formatAgentDisplayStateText(zhIntl, one), "正通过 Worker 工作");
  assert.equal(one.activityText, "Working through a Worker");
  const three = resolveAgentDisplayState({ status: "active" }, online(3), false, undefined, false, member);
  assert.equal(formatAgentDisplayStateText(enIntl, three), "Working through 3 Workers");
  assert.equal(formatAgentDisplayStateText(zhIntl, three), "正通过 3 个 Worker 工作");
  assert.equal(formatAgentDisplayStateText(enIntl, three, { withDetail: false }), "Working through 3 Workers");
  const none = resolveAgentDisplayState({ status: "active" }, online(), false, undefined, false, member);
  assert.equal(none.runningWorkers, undefined);
  assert.equal(formatAgentDisplayStateText(enIntl, none), "Online");
});

test("joint channel: another server's agent reads presence only, never a count", () => {
  const peer = resolveAgentDisplayState({ status: "active", serverId: "s2" }, online(1), false, undefined, false, member);
  assert.equal(peer.runningWorkersPresenceOnly, true);
  assert.equal(activityPresence(peer.activity, peer.runningWorkers), "busy");
  assert.equal(formatAgentDisplayStateText(enIntl, peer), "Working through Workers");
  assert.equal(formatAgentDisplayStateText(zhIntl, peer), "正通过 Worker 工作");
  const own = resolveAgentDisplayState({ status: "active", serverId: "s1" }, online(1), false, undefined, false, member);
  assert.equal(formatAgentDisplayStateText(enIntl, own), "Working through a Worker");
});

test("a Guest: the server sends presence (1), never the count, so it reads presence, not \"a Worker\"", () => {
  const seen = resolveAgentDisplayState({ status: "active", serverId: "s1" }, online(1), false, undefined, false, guest);
  assert.equal(seen.runningWorkersPresenceOnly, true);
  assert.equal(activityPresence(seen.activity, seen.runningWorkers), "busy");
  assert.equal(formatAgentDisplayStateText(enIntl, seen), "Working through Workers");
});

test("precedence: its own work, an error, offline, a delivery hold or a held Computer show as themselves", () => {
  const working = resolveAgentDisplayState({ status: "active" }, { activity: "working", activityDetail: "", detailKind: "other", runningWorkers: 2 }, false, undefined, false, member);
  assert.equal(formatAgentDisplayStateText(enIntl, working), "Working…", "its own state, not the Worker's");
  assert.equal(working.runningWorkers, 2, "the count is still there for a tooltip");
  const error = resolveAgentDisplayState({ status: "active" }, { activity: "error", activityDetail: "", detailKind: "other", runningWorkers: 2 }, false, undefined, false, member);
  assert.equal(error.runningWorkers, undefined);
  assert.equal(activityPresence(error.activity, error.runningWorkers), "error");
  const offline = resolveAgentDisplayState({ status: "active" }, { activity: "offline", activityDetail: "", detailKind: "none", runningWorkers: 2 }, false, undefined, false, member);
  assert.equal(activityPresence(offline.activity, offline.runningWorkers), "offline");
  const held = resolveAgentDisplayState({ status: "active" }, online(2, { deliveryHold: { reason: "provider_limit", detail: "quota_exhausted", since: 1 } }), false, undefined, false, member);
  assert.equal(held.runningWorkers, undefined, "provider limit: can't respond, never busy because of Workers");
  assert.equal(activityPresence(held.activity, held.runningWorkers), "online");
  const computerOffline = resolveAgentDisplayState({ status: "active", machineId: "m1" } as never, online(2), false, undefined, true, member);
  assert.equal(computerOffline.runningWorkers, undefined);
});

test("the store: the coarse state's count applies, and a push without it clears it", () => {
  useAgentStore.setState({ agents: [{ id: "a1", name: "a1", status: "active" } as never] });
  applyAgentActivityState({ agentId: "a1", state: "online", activity: "online", timestamp: 1, serverSeq: 10, runningWorkers: 2 });
  assert.equal(useAgentStore.getState().agentActivities.a1?.runningWorkers, 2);
  applyAgentActivityState({ agentId: "a1", state: "online", activity: "online", timestamp: 2, serverSeq: 11, runningWorkers: 1 });
  assert.equal(useAgentStore.getState().agentActivities.a1?.runningWorkers, 1, "same activity, a new count: applied");
  applyAgentActivityState({ agentId: "a1", state: "online", activity: "online", timestamp: 3, serverSeq: 12 });
  assert.equal(useAgentStore.getState().agentActivities.a1?.runningWorkers, undefined, "none");
  applyAgentActivityState({ agentId: "a1", state: "online", activity: "online", timestamp: 4, serverSeq: 13, runningWorkers: 1.5 });
  assert.equal(useAgentStore.getState().agentActivities.a1?.runningWorkers, undefined, "not a whole count: ignored");
});

test("every locale keeps the word Worker untranslated and says working through it, never processing, running or busy (Kirby)", async () => {
  const ids = ["activity.status.workingThroughWorker", "activity.status.workingThroughWorkers", "activity.status.workingThroughWorkersPresence"] as const;
  const forbidden = /process|running|busy|procesa|ejecuta|ocupad|processa|executa|処理|実行|ビジー|처리|실행|바쁨|处理|處理|執行|执行|运行|忙|обрабат|выполня|занят/i;
  for (const locale of ["en", "zh-cn", "es", "ja", "ko", "pt-br", "zh-tw", "ru"]) {
    const module = await import(`../src/i18n/messages/${locale}.ts`) as Record<string, Record<string, string>>;
    const catalog = Object.values(module).find((value) => typeof value === "object" && value !== null && ids[0] in value);
    assert.ok(catalog, `${locale}: catalog with the Worker presence strings`);
    for (const id of ids) {
      const text = catalog[id];
      assert.ok(text?.includes("Worker"), `${locale} ${id}: "${text}" keeps "Worker"`);
      assert.doesNotMatch(text, forbidden, `${locale} ${id}: "${text}"`);
    }
  }
});

test("the members table's Status column says the short Working for an agent working through its Workers; its own states stay", () => {
  assert.equal(membersStatusWordActivity({ activity: "online", runningWorkers: 2 }), "working");
  assert.equal(membersStatusWordActivity({ activity: "online", runningWorkers: 0 }), "online");
  assert.equal(membersStatusWordActivity({ activity: "online" }), "online");
  assert.equal(membersStatusWordActivity({ activity: "error", runningWorkers: 2 }), "error");
  assert.equal(membersStatusWordActivity({ activity: "thinking", runningWorkers: 1 }), "thinking");
});

test("busy only through its Workers: the busy light while not thinking or working itself", () => {
  assert.equal(isBusyThroughWorkers({ activity: "online", runningWorkers: 1 }), true);
  assert.equal(isBusyThroughWorkers({ activity: "online" }), false);
  assert.equal(isBusyThroughWorkers({ activity: "working", runningWorkers: 1 }), false, "its own work wins");
  assert.equal(isBusyThroughWorkers({ activity: "error", runningWorkers: 1 }), false);
});

test("the Members page's \"N agents working\" counts an agent working through its Workers, by the light's rule (Kirby)", () => {
  const agent = (id: string) => ({ id, name: id, status: "active", runtime: "claude", deletedAt: null });
  useServerStore.setState({ current: { id: "s1" } } as never);
  useAgentStore.setState({
    agents: [agent("self"), agent("workers"), agent("held"), agent("idle")] as never,
    agentActivities: {
      self: { ...online(2), activity: "working" },
      workers: online(2),
      held: online(1, { deliveryHold: { reason: "provider_limit", detail: "quota_exhausted", since: 1 } }),
      idle: online(),
    } as never,
  });
  assert.equal(selectWorkingAgentCount(useAgentStore.getState()), 2, "itself and through its Workers, once each; a held one and an idle one not");
});
